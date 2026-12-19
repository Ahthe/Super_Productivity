import type { Goals } from "../goals/model";
import { tags } from "../goals/model";

export type StructuredTaskInput = {
  /** Task body WITHOUT `- [ ] ` and WITHOUT trailing `#alias` (may include `@6am - @7am`). */
  body: string;
  /** Optional category or goal alias (without `#`). */
  alias?: string | null;
};

export type StructuredInsertResult = {
  content: string;
  /** Exact header lines (with indentation) newly created by this insertion, for clean undo cleanup. */
  createdHeaders: string[];
  /** Exact task lines inserted (with indentation and `- [ ] `). */
  insertedTaskLines: string[];
};

type SectionSpan = {
  /** Normalized alias path, e.g. ["career"] or ["gym", "walking"]. */
  pathKey: string;
  /** Line index of the `#alias` header line. */
  headerLine: number;
  /** Last non-empty line index belonging to this section (insert right after this line). */
  insertAfterLine: number;
  /** Indentation width (in spaces) of the header line. */
  headerIndent: number;
  /** Indentation string to use for direct child tasks under this header. */
  childIndent: string;
};

function indentWidth(raw: string): number {
  const lead = raw.slice(0, raw.length - raw.trimStart().length);
  return lead.replaceAll("\t", "    ").length;
}

/**
 * Strips an optional trailing `#alias` from a formatted task line if it matches a known goal/category alias.
 * Returns `{ body, alias }` so callers can format tasks cleanly into `#category` sections.
 */
export function splitTaskLineAlias(line: string, goals: Goals): StructuredTaskInput {
  const match = /\s+#(\S+)$/.exec(line);
  if (!match) return { body: line.trim(), alias: null };
  const candidate = match[1];
  const known = tags(goals).find((t) => t.alias.toLowerCase() === candidate.toLowerCase());
  if (!known) return { body: line.trim(), alias: null };
  return {
    body: line.slice(0, match.index).trim(),
    alias: known.alias,
  };
}

/**
 * Resolves the canonical hierarchical heading path for an alias:
 * - Category alias (e.g. `career`) -> `["career"]`
 * - Goal alias (e.g. `walking` under `gym`) -> `["gym", "walking"]` (or `["walking"]` if standalone on page)
 * - Unknown / empty -> `[]` (top-level uncategorized task)
 */
function resolveAliasPath(
  alias: string | null | undefined,
  goals: Goals,
  existingStandaloneGoals: Set<string>,
): string[] {
  if (!alias) return [];
  const lower = alias.toLowerCase();
  const cat = goals.categories.find((c) => c.alias.toLowerCase() === lower);
  if (cat) return [cat.alias];
  const goal = goals.goals.find((g) => !g.archived && g.alias.toLowerCase() === lower);
  if (goal) {
    if (existingStandaloneGoals.has(goal.alias.toLowerCase())) {
      return [goal.alias];
    }
    const parentCat = goals.categories.find((c) => c.id === goal.categoryId);
    return parentCat ? [parentCat.alias, goal.alias] : [goal.alias];
  }
  return [];
}

/**
 * Scans existing markdown lines (respecting code fences and indentation exactly like `parseTasks`)
 * to locate existing `#category` and nested `#goal` sections and where to insert new child tasks.
 */
function scanExistingSections(
  lines: string[],
  goals: Goals,
): {
  sections: Map<string, SectionSpan>;
  standaloneGoals: Set<string>;
  unclosedFence: boolean;
} {
  const byAlias = new Map(tags(goals).map((t) => [t.alias.toLowerCase(), t]));
  const sections = new Map<string, SectionSpan>();
  const standaloneGoals = new Set<string>();
  const stack: Array<{
    indent: number;
    alias: string;
    categoryId: string;
    goalId?: string;
    pathKey: string;
    span: SectionSpan;
  }> = [];

  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const indent = indentWidth(raw);
    if (!trimmed) continue;

    const marker = trimmed.match(/^(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker && trimmed === marker && marker.startsWith(fence)) fence = "";
      continue;
    }

    while (stack.length && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    if (!stack.length && indent >= 4) continue;
    if (marker) {
      fence = marker;
      continue;
    }

    const parent = stack.at(-1);
    const tag = trimmed.startsWith("#") ? byAlias.get(trimmed.slice(1).toLowerCase()) : undefined;
    if (tag) {
      const conflict = parent && parent.categoryId !== tag.categoryId;
      if (!conflict) {
        const pathKey = parent ? `${parent.pathKey}/${tag.alias.toLowerCase()}` : tag.alias.toLowerCase();
        if (!parent && tag.goalId) standaloneGoals.add(tag.alias.toLowerCase());
        const span: SectionSpan = {
          pathKey,
          headerLine: i,
          insertAfterLine: i,
          headerIndent: indent,
          childIndent: " ".repeat(indent + 2),
        };
        // Keep the latest occurrence of a section on the page so new tasks land in the active block
        sections.set(pathKey, span);
        // Extend parent section's insertAfterLine to encompass this nested child section
        for (const anc of stack) anc.span.insertAfterLine = i;
        stack.push({
          indent,
          alias: tag.alias,
          categoryId: tag.categoryId,
          goalId: tag.goalId,
          pathKey,
          span,
        });
      }
      continue;
    }

    // Any non-empty indented content under active section(s) extends their insertion point
    for (const anc of stack) {
      anc.span.insertAfterLine = i;
      if (/^[-*]\s+\[[ xX]\]/.test(trimmed) && anc === stack.at(-1)) {
        anc.span.childIndent = raw.slice(0, raw.length - raw.trimStart().length);
      }
    }
  }

  return { sections, standaloneGoals, unclosedFence: Boolean(fence) };
}

/**
 * Inserts tasks cleanly into a Super Productivity markdown page using native hierarchical
 * `#category` / `  #goal` section grouping:
 * - Reuses existing `#category` or `#category -> #goal` sections on the page (matching indentation).
 * - Groups multiple new tasks sharing a category under a single clean `#category` heading.
 * - Keeps uncategorized tasks cleanly separated at column 0 without inheriting prior category scope.
 */
export function insertStructuredTasks(
  content: string,
  items: StructuredTaskInput[],
  goals: Goals,
): StructuredInsertResult {
  if (!items.length) {
    return { content, createdHeaders: [], insertedTaskLines: [] };
  }

  const lines = content ? content.split("\n") : [];
  const { sections, standaloneGoals } = scanExistingSections(lines, goals);

  // Group items by resolved section path (preserving first-seen section order)
  const grouped = new Map<string, { path: string[]; bodies: string[] }>();
  for (const item of items) {
    const path = resolveAliasPath(item.alias, goals, standaloneGoals);
    const key = path.map((p) => p.toLowerCase()).join("/");
    const existing = grouped.get(key);
    if (existing) {
      existing.bodies.push(item.body);
    } else {
      grouped.set(key, { path, bodies: [item.body] });
    }
  }

  // Track edits as insertions after existing line indices + new blocks to append at end
  const insertionsByLine = new Map<number, string[]>();
  const appendBlocks: string[][] = [];
  const createdHeaders: string[] = [];
  const insertedTaskLines: string[] = [];

  // Track newly created top-level category blocks so multiple goals under the same new category share ONE header
  const pendingCategoryBlocks = new Map<string, string[]>();

  for (const [key, group] of grouped) {
    if (group.path.length === 0) {
      // Top-level uncategorized tasks
      const taskLines = group.bodies.map((b) => `- [ ] ${b}`);
      insertedTaskLines.push(...taskLines);
      appendBlocks.push(taskLines);
      continue;
    }

    // Case 1: Exact target section (e.g. `#career` or `#gym` -> `  #walking`) already exists on page!
    const exactSpan = sections.get(key);
    if (exactSpan) {
      const taskLines = group.bodies.map((b) => `${exactSpan.childIndent}- [ ] ${b}`);
      insertedTaskLines.push(...taskLines);
      const bucket = insertionsByLine.get(exactSpan.insertAfterLine) ?? [];
      bucket.push(...taskLines);
      insertionsByLine.set(exactSpan.insertAfterLine, bucket);
      continue;
    }

    // Case 2: Nested goal (`["gym", "walking"]`) where parent `#gym` already exists on page!
    if (group.path.length === 2) {
      const parentKey = group.path[0].toLowerCase();
      const parentSpan = sections.get(parentKey);
      if (parentSpan) {
        const goalHeader = `${parentSpan.childIndent}#${group.path[1]}`;
        const taskIndent = `${parentSpan.childIndent}  `;
        const taskLines = group.bodies.map((b) => `${taskIndent}- [ ] ${b}`);
        createdHeaders.push(goalHeader);
        insertedTaskLines.push(...taskLines);
        const bucket = insertionsByLine.get(parentSpan.insertAfterLine) ?? [];
        bucket.push(goalHeader, ...taskLines);
        insertionsByLine.set(parentSpan.insertAfterLine, bucket);
        continue;
      }

      // Or parent `#gym` was already created as a pending new block in this same turn
      const pendingParent = pendingCategoryBlocks.get(parentKey);
      if (pendingParent) {
        const goalHeader = `  #${group.path[1]}`;
        const taskLines = group.bodies.map((b) => `    - [ ] ${b}`);
        createdHeaders.push(goalHeader);
        insertedTaskLines.push(...taskLines);
        pendingParent.push(goalHeader, ...taskLines);
        continue;
      }

      // Neither `#gym` nor `#walking` exists yet -> create clean nested block
      const catHeader = `#${group.path[0]}`;
      const goalHeader = `  #${group.path[1]}`;
      const taskLines = group.bodies.map((b) => `    - [ ] ${b}`);
      createdHeaders.push(catHeader, goalHeader);
      insertedTaskLines.push(...taskLines);
      const block = [catHeader, goalHeader, ...taskLines];
      pendingCategoryBlocks.set(parentKey, block);
      appendBlocks.push(block);
      continue;
    }

    // Case 3: New top-level category (`["career"]`) not yet on page
    const catKey = group.path[0].toLowerCase();
    const pendingParent = pendingCategoryBlocks.get(catKey);
    if (pendingParent) {
      const taskLines = group.bodies.map((b) => `  - [ ] ${b}`);
      insertedTaskLines.push(...taskLines);
      // Insert category-level tasks right after the `#category` header (before any nested `#goal` blocks)
      pendingParent.splice(1, 0, ...taskLines);
      continue;
    }

    const catHeader = `#${group.path[0]}`;
    const taskLines = group.bodies.map((b) => `  - [ ] ${b}`);
    createdHeaders.push(catHeader);
    insertedTaskLines.push(...taskLines);
    const block = [catHeader, ...taskLines];
    pendingCategoryBlocks.set(catKey, block);
    appendBlocks.push(block);
  }

  // Apply mid-document insertions cleanly from bottom to top so line indices never shift
  const nextLines = [...lines];
  const sortedIndices = [...insertionsByLine.keys()].sort((a, b) => b - a);
  for (const idx of sortedIndices) {
    const toInsert = insertionsByLine.get(idx);
    if (toInsert?.length) {
      nextLines.splice(idx + 1, 0, ...toInsert);
    }
  }

  // Trim trailing blank lines before appending brand-new sections so spacing is crisp & consistent
  while (nextLines.length > 0 && nextLines[nextLines.length - 1].trim() === "" && appendBlocks.length > 0) {
    nextLines.pop();
  }

  for (const block of appendBlocks) {
    const isCategorizedBlock = block[0]?.startsWith("#");
    const lastLine = nextLines.at(-1);
    const needsBlankSeparator =
      nextLines.length > 0 &&
      lastLine !== undefined &&
      lastLine.trim() !== "" &&
      (isCategorizedBlock || indentWidth(lastLine) > 0);
    if (needsBlankSeparator) {
      nextLines.push("");
    }
    nextLines.push(...block);
  }

  return {
    content: nextLines.join("\n"),
    createdHeaders,
    insertedTaskLines,
  };
}

/**
 * After removing undone task lines, cleans up any `#category` / `  #goal` headers that were
 * created by this exact insertion ONLY if they now have zero remaining indented child lines.
 * Preserves any header that still has subsequent tasks or notes beneath it!
 */
export function pruneEmptyCreatedHeaders(content: string, createdHeaders: string[]): string {
  if (!createdHeaders.length || !content) return content;
  const targetHeaders = new Set(createdHeaders);
  let lines = content.split("\n");
  let changed = true;

  // Iterate so removing an empty nested `  #goal` can then expose an empty parent `#category`
  while (changed) {
    changed = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!targetHeaders.has(line)) continue;
      const myIndent = indentWidth(line);
      let hasChild = false;
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].trim()) continue;
        if (indentWidth(lines[j]) > myIndent) {
          hasChild = true;
        }
        break;
      }
      if (!hasChild) {
        lines.splice(i, 1);
        // Clean up any redundant blank line left right before or after the removed header
        if (i > 0 && lines[i - 1]?.trim() === "" && (i >= lines.length || lines[i]?.trim() === "")) {
          lines.splice(i - 1, 1);
          i--;
        }
        changed = true;
      }
    }
  }

  // Trim leading/trailing redundant blank lines created by header removal
  while (lines.length > 0 && lines[0].trim() === "" && content.trimStart() === content) {
    lines.shift();
  }
  while (lines.length > 0 && lines[lines.length - 1].trim() === "" && !content.endsWith("\n")) {
    lines.pop();
  }
  return lines.join("\n");
}

/**
 * Computes a minimal single-span CodeMirror replacement `{ from, to, insert }` between
 * `prevText` and `nextText` so live editor edits preserve cursor/scroll/decorations cleanly.
 */
export function minimalTextChange(
  prevText: string,
  nextText: string,
): { from: number; to: number; insert: string } | null {
  if (prevText === nextText) return null;
  let start = 0;
  const minLen = Math.min(prevText.length, nextText.length);
  while (start < minLen && prevText.charCodeAt(start) === nextText.charCodeAt(start)) {
    start++;
  }
  let endPrev = prevText.length;
  let endNext = nextText.length;
  while (endPrev > start && endNext > start && prevText.charCodeAt(endPrev - 1) === nextText.charCodeAt(endNext - 1)) {
    endPrev--;
    endNext--;
  }
  return {
    from: start,
    to: endPrev,
    insert: nextText.slice(start, endNext),
  };
}

/**
 * Computes minimal per-line CodeMirror changes when line count is unchanged (such as batch
 * day-plan time-blocking), keeping every task checkbox `[` outside change spans so CodeMirror
 * `reconcile(doc, text, tr)` preserves 100% of permanent task IDs without spawning `retainedBlocks`.
 */
export function minimalLineChanges(
  prevText: string,
  nextText: string,
): Array<{ from: number; to: number; insert: string }> {
  if (prevText === nextText) return [];
  const prevLines = prevText.split("\n");
  const nextLines = nextText.split("\n");
  if (prevLines.length === nextLines.length) {
    const changes: Array<{ from: number; to: number; insert: string }> = [];
    let offset = 0;
    for (let i = 0; i < prevLines.length; i++) {
      const a = prevLines[i];
      const b = nextLines[i];
      if (a !== b) {
        const diff = minimalTextChange(a, b);
        if (diff) {
          changes.push({
            from: offset + diff.from,
            to: offset + diff.to,
            insert: diff.insert,
          });
        }
      }
      offset += a.length + 1;
    }
    return changes;
  }
  const single = minimalTextChange(prevText, nextText);
  return single ? [single] : [];
}
