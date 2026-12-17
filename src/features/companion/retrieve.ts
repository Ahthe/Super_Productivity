import type { Document } from "../../utils/atoms/multi-document";

const stop = new Set(
  "i me my mine on about a the what is was when did for to and or that it this how in of can you could from have do we please tell find write wrote note notes page pages".split(
    " ",
  ),
);
function tokens(text: string) {
  return (
    text
      .toLowerCase()
      .normalize("NFKC")
      .match(/[\p{L}\p{N}]+/gu)
      ?.filter((w) => !stop.has(w)) ?? []
  );
}
const cache = new WeakMap<Document, ReturnType<typeof chunks>>();
function chunks(page: Document) {
  const lines = page.content.split(/\n/);
  const out: { snippet: string; words: string[]; line: number }[] = [];
  lines.forEach((line, i) => {
    if (!line.trim() || /password|api[_ -]?key|private key|bearer |access[_ -]?token|secret|sk-[\w-]{16}/i.test(line))
      return;
    for (let j = 0; j < line.length; j += 320) {
      const snippet = line.slice(j, j + 360).trim();
      out.push({ snippet, words: tokens([page.title, page.dateKey, snippet].join(" ")), line: i + 1 });
    }
  });
  return out;
}

// Local BM25 over immutable page snapshots. The index never goes to the server.
export function retrieve(docs: Document[], query: string) {
  const terms = Array.from(new Set(tokens(query))).slice(0, 32);
  if (!terms.length) return [];
  const rows = docs
    .filter((d) => !d.trashedAt)
    .flatMap((page) => {
      let items = cache.get(page);
      if (!items) {
        items = chunks(page);
        cache.set(page, items);
      }
      return items.map((item) => ({ ...item, page }));
    });
  if (!rows.length) return [];
  const avg = rows.reduce((a, b) => a + b.words.length, 0) / rows.length || 1;
  const weights = terms.map((t) =>
    Math.log((rows.length + 1) / (0.5 + rows.filter((r) => r.words.includes(t)).length)),
  );
  return rows
    .map((r) => {
      const score = terms.reduce((s, t, i) => {
        const count = r.words.filter((w) => w === t).length;
        return s + (weights[i] * count * 2.2) / (count + 1.2 * (0.25 + (0.75 * r.words.length) / avg));
      }, 0);
      return {
        score,
        snippet: r.snippet,
        source: (r.page.dateKey || r.page.title || "Untitled").slice(0, 50),
        line: r.line,
      };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map(({ snippet, source, line }, i) => ({ ref: i + 1, source, line, snippet }));
}
