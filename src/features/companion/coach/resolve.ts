import type { Document } from "../../../utils/atoms/multi-document";
export type Candidate = { id: string; page: string; title: string; from: number; label: string };
function tokens(value: string) {
  return (
    value
      .toLowerCase()
      .normalize("NFKC")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
    .filter((s) => !["my", "the", "a", "as", "task", "please"].includes(s))
    .map((s) => (s === "running" ? "run" : s === "walking" ? "walk" : s));
}
export function choices(docs: Document[], activeId: string, today: string, query: string) {
  const terms = tokens(query);
  if (!terms.length) return [];
  return docs
    .filter((p) => !p.trashedAt && (p.id === activeId || p.dateKey === today))
    .flatMap((p) =>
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
            (p.id === activeId ? "current page" : "today") +
            ", line " +
            p.content.slice(0, t.from).split("\n").length +
            ")",
        })),
    );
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
