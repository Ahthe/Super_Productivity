import type { Document } from "../../utils/atoms/multi-document";
import type { Block } from "../calendar/timeline";
import type { Goal } from "../goals/model";
import { reconcile as reconcileTasks } from "../goals/tasks";

export type TextReconcileResult =
  | { kind: "identical"; merged: string }
  | { kind: "local"; merged: string }
  | { kind: "remote"; merged: string }
  | { kind: "merged_clean"; merged: string }
  | {
      kind: "merged_with_recovery";
      merged: string;
      alternate: string;
      reason: "overlapping_edit";
    };

type EditHunk = {
  baseStart: number;
  baseEnd: number;
  insert: string[];
};

const TASK_CHECKBOX_RE = /^(\s*[-*]\s+)\[([ xX])\](\s*.*)$/;

/**
 * Computes line-level edit hunks transforming `baseLines` into `targetLines`
 * using a Myers/LCS dynamic programming diff with prefix/suffix trimming so
 * common large documents stay fast and O(changed_window^2).
 */
function diffLineHunks(baseLines: string[], targetLines: string[]): EditHunk[] {
  let prefix = 0;
  const minLen = Math.min(baseLines.length, targetLines.length);
  while (prefix < minLen && baseLines[prefix] === targetLines[prefix]) {
    prefix++;
  }

  let baseEnd = baseLines.length;
  let targetEnd = targetLines.length;
  while (baseEnd > prefix && targetEnd > prefix && baseLines[baseEnd - 1] === targetLines[targetEnd - 1]) {
    baseEnd--;
    targetEnd--;
  }

  const a = baseLines.slice(prefix, baseEnd);
  const b = targetLines.slice(prefix, targetEnd);
  if (a.length === 0 && b.length === 0) return [];

  // Fallback to a single coarse hunk if the changed middle window is very large
  if (a.length * b.length > 250_000) {
    return [{ baseStart: prefix, baseEnd, insert: b }];
  }

  const n = a.length;
  const m = b.length;
  // LCS length table (flat Int32Array for low allocation overhead)
  const cols = m + 1;
  const dp = new Int32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i--) {
    const rowOff = i * cols;
    const nextOff = (i + 1) * cols;
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[rowOff + j] = dp[nextOff + j + 1] + 1;
      } else {
        const down = dp[nextOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  // Reconstruct matched anchor pairs (ai, bj)
  const matches: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      matches.push([i, j]);
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  matches.push([n, m]);

  const hunks: EditHunk[] = [];
  let prevA = 0;
  let prevB = 0;
  for (const [ai, bj] of matches) {
    if (ai > prevA || bj > prevB) {
      hunks.push({
        baseStart: prefix + prevA,
        baseEnd: prefix + ai,
        insert: b.slice(prevB, bj),
      });
    }
    prevA = ai + 1;
    prevB = bj + 1;
  }

  return hunks;
}

function linesEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Safely merges a single overlapping task line when one side toggled `[ ]` -> `[x]`
 * and the other edited the task's text (or both checked the exact same task).
 */
function tryMergeSingleTaskLine(baseLine: string, localLine: string, remoteLine: string): string | null {
  const bMatch = TASK_CHECKBOX_RE.exec(baseLine);
  const lMatch = TASK_CHECKBOX_RE.exec(localLine);
  const rMatch = TASK_CHECKBOX_RE.exec(remoteLine);
  if (!bMatch || !lMatch || !rMatch) return null;

  const baseChecked = bMatch[2].toLowerCase() === "x";
  const localChecked = lMatch[2].toLowerCase() === "x";
  const remoteChecked = rMatch[2].toLowerCase() === "x";
  const baseBody = bMatch[3];
  const localBody = lMatch[3];
  const remoteBody = rMatch[3];

  const mergedChecked = localChecked || remoteChecked || (baseChecked && localChecked && remoteChecked);
  const checkChar = mergedChecked ? "x" : " ";

  if (localBody === baseBody && remoteBody !== baseBody) {
    return `${rMatch[1]}[${checkChar}]${remoteBody}`;
  }
  if (remoteBody === baseBody && localBody !== baseBody) {
    return `${lMatch[1]}[${checkChar}]${localBody}`;
  }
  if (localBody === remoteBody) {
    return `${lMatch[1]}[${checkChar}]${localBody}`;
  }
  return null;
}

/**
 * Safely merges two edits to the same single line when they touch non-overlapping
 * character regions (e.g. one side edits the prefix and the other edits the suffix),
 * or when both sides purely appended distinct text at the end of the line.
 */
function tryMergeSingleLineNonOverlapping(
  baseLine: string,
  localLine: string,
  remoteLine: string,
): string | null {
  const taskMerged = tryMergeSingleTaskLine(baseLine, localLine, remoteLine);
  if (taskMerged !== null) return taskMerged;

  const findEditSpan = (base: string, target: string) => {
    let start = 0;
    const minLen = Math.min(base.length, target.length);
    while (start < minLen && base[start] === target[start]) start++;
    let baseEnd = base.length;
    let targetEnd = target.length;
    while (baseEnd > start && targetEnd > start && base[baseEnd - 1] === target[targetEnd - 1]) {
      baseEnd--;
      targetEnd--;
    }
    return { start, end: baseEnd, insert: target.slice(start, targetEnd) };
  };

  const le = findEditSpan(baseLine, localLine);
  const re = findEditSpan(baseLine, remoteLine);

  // Local edited strictly before remote
  if (le.end <= re.start && !(le.start === le.end && re.start === re.end && le.start === re.start)) {
    return (
      baseLine.slice(0, le.start) +
      le.insert +
      baseLine.slice(le.end, re.start) +
      re.insert +
      baseLine.slice(re.end)
    );
  }
  // Remote edited strictly before local
  if (re.end <= le.start && !(le.start === le.end && re.start === re.end && le.start === re.start)) {
    return (
      baseLine.slice(0, re.start) +
      re.insert +
      baseLine.slice(re.end, le.start) +
      le.insert +
      baseLine.slice(le.end)
    );
  }
  // Both devices purely appended different text to the end of the same line while offline
  if (
    le.start === baseLine.length &&
    le.end === baseLine.length &&
    re.start === baseLine.length &&
    re.end === baseLine.length &&
    le.insert.length > 0 &&
    re.insert.length > 0
  ) {
    const first = le.insert <= re.insert ? le.insert : re.insert;
    const second = first === le.insert ? re.insert : le.insert;
    const needsSpace =
      first.length > 0 &&
      second.length > 0 &&
      !/\s$/.test(first) &&
      !/^\s/.test(second);
    return `${baseLine}${first}${needsSpace ? " " : ""}${second}`;
  }
  return null;
}

/**
 * Deterministic canonical tie-breaker for truly conflicting overlapping edits so every
 * device independently converges to the exact same canonical document without clock skew.
 */
function pickDeterministicCanonical(localText: string, remoteText: string): { canonical: string; alternate: string } {
  const localTrim = localText.trim();
  const remoteTrim = remoteText.trim();
  if (!localTrim && remoteTrim) return { canonical: remoteText, alternate: localText };
  if (!remoteTrim && localTrim) return { canonical: localText, alternate: remoteText };
  // Lexicographic ordering guarantees identical convergence regardless of which device reconciles first
  if (localText >= remoteText) {
    return { canonical: localText, alternate: remoteText };
  }
  return { canonical: remoteText, alternate: localText };
}

/**
 * Three-way automatic reconciliation for plain-text Markdown documents.
 *
 * B = last acknowledged common document (null if unknown)
 * L = current local document
 * R = incoming remote document
 *
 * Never injects conflict markers (`<<<<<<<` or `--- Cloud version ---`) into user documents.
 * Non-overlapping edits on different lines merge cleanly.
 * Truly overlapping edits converge deterministically and return the alternate text for Recovery History.
 */
export function reconcileDocumentText(base: string | null, local: string, remote: string): TextReconcileResult {
  if (local === remote) {
    return { kind: "identical", merged: local };
  }
  if (base !== null) {
    if (local === base) return { kind: "remote", merged: remote };
    if (remote === base) return { kind: "local", merged: local };
  }

  // If no common base is available, check simple prefix/suffix containment before falling back to recovery
  if (base === null) {
    if (local.trim() === "") return { kind: "remote", merged: remote };
    if (remote.trim() === "") return { kind: "local", merged: local };
    if (remote.startsWith(local) || remote.endsWith(local)) {
      return { kind: "remote", merged: remote };
    }
    if (local.startsWith(remote) || local.endsWith(remote)) {
      return { kind: "local", merged: local };
    }
    // Try empty-base line diff if lines are completely disjoint (e.g. both appended distinct lines to blank doc)
    const localLines = local.split("\n");
    const remoteLines = remote.split("\n");
    const localSet = new Set(localLines);
    const sharedCount = remoteLines.filter((l) => localSet.has(l)).length;
    if (sharedCount > 0) {
      // Reconstruct using shared lines as pseudo-base
      const pseudoBase = localLines.filter((l) => remoteLines.includes(l)).join("\n");
      if (pseudoBase.length > 0 && pseudoBase !== local && pseudoBase !== remote) {
        const viaPseudo = reconcileDocumentText(pseudoBase, local, remote);
        if (viaPseudo.kind === "merged_clean") {
          return viaPseudo;
        }
      }
    }
    const { canonical, alternate } = pickDeterministicCanonical(local, remote);
    return { kind: "merged_with_recovery", merged: canonical, alternate, reason: "overlapping_edit" };
  }

  const baseLines = base === "" ? [] : base.split("\n");
  const localLines = local === "" ? [] : local.split("\n");
  const remoteLines = remote === "" ? [] : remote.split("\n");

  const localHunks = diffLineHunks(baseLines, localLines);
  const remoteHunks = diffLineHunks(baseLines, remoteLines);

  if (localHunks.length === 0) return { kind: "remote", merged: remote };
  if (remoteHunks.length === 0) return { kind: "local", merged: local };

  const out: string[] = [];
  let cursor = 0;
  let li = 0;
  let ri = 0;
  let hadConflict = false;

  const hunksOverlap = (a: EditHunk, b: EditHunk): boolean => {
    if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) {
      return a.baseStart === b.baseStart;
    }
    if (a.baseStart === a.baseEnd) {
      return a.baseStart > b.baseStart && a.baseStart < b.baseEnd;
    }
    if (b.baseStart === b.baseEnd) {
      return b.baseStart > a.baseStart && b.baseStart < a.baseEnd;
    }
    return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
  };

  while (li < localHunks.length || ri < remoteHunks.length) {
    const lh = localHunks[li];
    const rh = remoteHunks[ri];

    if (lh && (!rh || (lh.baseEnd <= rh.baseStart && !hunksOverlap(lh, rh)))) {
      if (lh.baseStart > cursor) out.push(...baseLines.slice(cursor, lh.baseStart));
      out.push(...lh.insert);
      cursor = lh.baseEnd;
      li++;
      continue;
    }

    if (rh && (!lh || (rh.baseEnd <= lh.baseStart && !hunksOverlap(lh, rh)))) {
      if (rh.baseStart > cursor) out.push(...baseLines.slice(cursor, rh.baseStart));
      out.push(...rh.insert);
      cursor = rh.baseEnd;
      ri++;
      continue;
    }

    // Both lh and rh exist and overlap — collect the full overlapping cluster
    if (lh && rh) {
      let clusterStart = Math.min(lh.baseStart, rh.baseStart);
      let clusterEnd = Math.max(lh.baseEnd, rh.baseEnd);
      const clusterL: EditHunk[] = [lh];
      const clusterR: EditHunk[] = [rh];
      li++;
      ri++;

      let expanded = true;
      while (expanded) {
        expanded = false;
        const clusterSpan: EditHunk = { baseStart: clusterStart, baseEnd: clusterEnd, insert: [] };
        while (li < localHunks.length && hunksOverlap(localHunks[li], clusterSpan)) {
          clusterStart = Math.min(clusterStart, localHunks[li].baseStart);
          clusterEnd = Math.max(clusterEnd, localHunks[li].baseEnd);
          clusterL.push(localHunks[li]);
          li++;
          expanded = true;
        }
        while (ri < remoteHunks.length && hunksOverlap(remoteHunks[ri], clusterSpan)) {
          clusterStart = Math.min(clusterStart, remoteHunks[ri].baseStart);
          clusterEnd = Math.max(clusterEnd, remoteHunks[ri].baseEnd);
          clusterR.push(remoteHunks[ri]);
          ri++;
          expanded = true;
        }
      }

      if (clusterStart > cursor) out.push(...baseLines.slice(cursor, clusterStart));

      const applyCluster = (hunks: EditHunk[]): string[] => {
        const res: string[] = [];
        let pos = clusterStart;
        for (const h of hunks) {
          if (h.baseStart > pos) res.push(...baseLines.slice(pos, h.baseStart));
          res.push(...h.insert);
          pos = h.baseEnd;
        }
        if (clusterEnd > pos) res.push(...baseLines.slice(pos, clusterEnd));
        return res;
      };

      const localClusterLines = applyCluster(clusterL);
      const remoteClusterLines = applyCluster(clusterR);

      if (linesEqual(localClusterLines, remoteClusterLines)) {
        // Both devices made the exact same edit (e.g. both checked the same task!)
        out.push(...localClusterLines);
      } else if (
        clusterEnd - clusterStart === 0 &&
        localClusterLines.length > 0 &&
        remoteClusterLines.length > 0
      ) {
        // Both devices inserted new lines at the same insertion point (e.g. end of file!):
        // Combine both cleanly in deterministic order without losing either!
        const first = localClusterLines.join("\n") <= remoteClusterLines.join("\n") ? localClusterLines : remoteClusterLines;
        const second = first === localClusterLines ? remoteClusterLines : localClusterLines;
        out.push(...first, ...second);
      } else if (
        clusterEnd - clusterStart === 1 &&
        localClusterLines.length === 1 &&
        remoteClusterLines.length === 1
      ) {
        // Single-line overlap: check safe task checkbox + text merge or non-overlapping intra-line merge
        const lineMerged = tryMergeSingleLineNonOverlapping(
          baseLines[clusterStart],
          localClusterLines[0],
          remoteClusterLines[0],
        );
        if (lineMerged !== null) {
          out.push(lineMerged);
        } else {
          hadConflict = true;
          const { canonical } = pickDeterministicCanonical(
            localClusterLines.join("\n"),
            remoteClusterLines.join("\n"),
          );
          out.push(...canonical.split("\n"));
        }
      } else {
        hadConflict = true;
        const { canonical } = pickDeterministicCanonical(
          localClusterLines.join("\n"),
          remoteClusterLines.join("\n"),
        );
        out.push(...canonical.split("\n"));
      }

      cursor = clusterEnd;
    }
  }

  if (cursor < baseLines.length) {
    out.push(...baseLines.slice(cursor));
  }

  const merged = out.join("\n");
  if (!hadConflict) {
    return { kind: "merged_clean", merged };
  }

  // Deterministic full-document alternate selection for Recovery History so the non-winning
  // edits are 100% preserved and recoverable later.
  const alternate = merged === local ? remote : local;
  return {
    kind: "merged_with_recovery",
    merged,
    alternate,
    reason: "overlapping_edit",
  };
}

/**
 * Merges two Document records (metadata, tasks, completed map, modules, schedule maps)
 * around a reconciled content string without ever duplicating task completions.
 */
export function mergeDocumentRecords(
  local: Document,
  remote: Document,
  mergedContent: string,
): Document {
  // Completed map: merge by stable task ID, keeping earliest earned date per task ID (idempotent!)
  const mergedCompleted: NonNullable<Document["completed"]> = { ...(remote.completed ?? {}) };
  for (const [taskId, localDone] of Object.entries(local.completed ?? {})) {
    const existing = mergedCompleted[taskId];
    if (!existing) {
      mergedCompleted[taskId] = localDone;
    } else if (localDone.date < existing.date) {
      mergedCompleted[taskId] = { ...existing, date: localDone.date };
    }
  }

  // Inline modules: merge by stable module ID
  const modMap = new Map((remote.modules ?? []).map((m) => [m.id, m]));
  for (const mod of local.modules ?? []) {
    if (!modMap.has(mod.id)) {
      modMap.set(mod.id, mod);
    }
  }

  const baseForTasks: Document = {
    ...remote,
    tasks: [...(remote.tasks ?? []), ...(local.tasks ?? []).filter((t) => !(remote.tasks ?? []).some((rt) => rt.id === t.id))],
  };

  // Prefer active over trashed only if neither is explicitly trashed, otherwise keep remote trash state
  const trashedAt = remote.trashedAt ?? local.trashedAt;
  const trashedDateKey = trashedAt !== undefined ? (remote.trashedDateKey ?? local.trashedDateKey) : undefined;
  const dateKey = trashedAt !== undefined ? undefined : (remote.dateKey ?? local.dateKey);

  return {
    ...remote,
    id: remote.id || local.id,
    title: local.title || remote.title,
    dateKey,
    trashedAt,
    trashedDateKey,
    pinned: trashedAt !== undefined ? false : Boolean(remote.pinned || local.pinned),
    content: mergedContent,
    lastModified: Math.max(local.lastModified ?? 0, remote.lastModified ?? 0, Date.now()),
    tasks: reconcileTasks(baseForTasks, mergedContent),
    completed: Object.keys(mergedCompleted).length > 0 ? mergedCompleted : undefined,
    modules: modMap.size > 0 ? [...modMap.values()] : undefined,
    scheduleDates: { ...(remote.scheduleDates ?? {}), ...(local.scheduleDates ?? {}) },
    scheduleInstants: { ...(remote.scheduleInstants ?? {}), ...(local.scheduleInstants ?? {}) },
    retainedBlocks: { ...(remote.retainedBlocks ?? {}), ...(local.retainedBlocks ?? {}) },
    version: crypto.randomUUID(),
  };
}

/**
 * Structured entity reconciliation for Goal records: preserves targetHistory union by version ID.
 */
export function mergeGoalRecords(local: Goal, remote: Goal): Goal {
  const historyById = new Map((remote.targetHistory ?? []).map((v) => [v.id, v]));
  for (const v of local.targetHistory ?? []) {
    if (!historyById.has(v.id)) {
      historyById.set(v.id, v);
    }
  }
  const mergedHistory = [...historyById.values()].sort((a, b) => a.from.localeCompare(b.from));
  return {
    ...remote,
    ...local,
    targetHistory: mergedHistory.length > 0 ? mergedHistory : undefined,
  };
}

/**
 * Structured entity reconciliation for Calendar Block records: preserves stable taskId link.
 */
export function mergeCalendarBlockRecords(local: Block, remote: Block): Block {
  return {
    ...remote,
    ...local,
    id: remote.id || local.id,
    taskId: local.taskId ?? remote.taskId,
  };
}
