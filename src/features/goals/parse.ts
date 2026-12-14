export type Tag = { alias: string; categoryId: string; goalId?: string };
export type Parsed = { from: number; title: string; checked: boolean; categoryId?: string; goalId?: string };

export function parseTasks(text: string, tags: Tag[]): Parsed[] {
  const byAlias = new Map(tags.map((t) => [t.alias.toLowerCase(), t]));
  const stack: { indent: number; categoryId?: string; goalId?: string }[] = [];
  const out: Parsed[] = [];
  let fence = "",
    offset = 0;
  for (const raw of text.split("\n")) {
    const from = offset;
    offset += raw.length + 1;
    const line = raw.trim();
    const indent = raw.slice(0, raw.length - raw.trimStart().length).replaceAll("\t", "    ").length;
    if (!line) continue;
    const marker = line.match(/^(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker && line === marker && marker.startsWith(fence)) fence = "";
      continue;
    }
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    if (!stack.length && indent >= 4) continue;
    if (marker) {
      fence = marker;
      continue;
    }
    const parent = stack.at(-1);
    const tag = line.startsWith("#") ? byAlias.get(line.slice(1).toLowerCase()) : undefined;
    if (tag) {
      const conflict = parent && parent.categoryId !== tag.categoryId;
      stack.push(conflict ? { indent } : { indent, ...tag });
      continue;
    }
    const match = line.match(/^[-*]\s+\[([ xX])\](?:\s+(.*))?$/);
    if (!match) continue;
    const title = match[2] ?? "";
    const inline = title.match(/\s+#(\S+)$/);
    const override = inline ? byAlias.get(inline[1].toLowerCase()) : undefined;
    const scope = override ?? parent;
    out.push({
      from,
      title: override ? title.slice(0, inline?.index) : title,
      checked: match[1] !== " ",
      categoryId: scope?.categoryId,
      goalId: scope?.goalId,
    });
    stack.push({ indent, categoryId: scope?.categoryId, goalId: scope?.goalId });
  }
  return out;
}
