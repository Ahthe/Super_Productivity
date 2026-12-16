import { getDefaultStore } from "jotai";
import { showToast } from "../../utils/components/toast";
import { goalsAtom, type Goal, type Goals } from "../goals/model";
import { dateKey } from "../pages/navigation";
import { scoped } from "../sync/scope";
import { computeElapsedMs, computeWholeMinutes, getFocusController, registerFocusLifecycleHooks } from "./timer-engine";
import { FOCUS_STORAGE_KEYS, focusEntryIdForSession, type FocusSession, type FocusSessionContext } from "./types";

type FocusCreditLedger = {
  logged: Record<string, { entryId: string; goalId: string; amount: number; date: string; at: number }>;
  undone: Record<string, number>;
};

const EMPTY_LEDGER: FocusCreditLedger = { logged: {}, undone: {} };
const MAX_LEDGER_ENTRIES = 120;

let ledgerLifecycleWired = false;

function ledgerKey(scopeId?: string): string {
  return scoped(FOCUS_STORAGE_KEYS.LEDGER, scopeId);
}

function readLedger(scopeId?: string): FocusCreditLedger {
  if (typeof localStorage === "undefined") return { logged: {}, undone: {} };
  try {
    const raw = localStorage.getItem(ledgerKey(scopeId));
    if (!raw) return { logged: {}, undone: {} };
    const parsed = JSON.parse(raw) as Partial<FocusCreditLedger>;
    return {
      logged: parsed.logged && typeof parsed.logged === "object" ? { ...parsed.logged } : {},
      undone: parsed.undone && typeof parsed.undone === "object" ? { ...parsed.undone } : {},
    };
  } catch {
    return { ...EMPTY_LEDGER, logged: {}, undone: {} };
  }
}

function pruneRecord<T>(record: Record<string, T>): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.length <= MAX_LEDGER_ENTRIES) return record;
  const trimmed: Record<string, T> = {};
  for (const k of keys.slice(keys.length - MAX_LEDGER_ENTRIES)) {
    trimmed[k] = record[k];
  }
  return trimmed;
}

function writeLedger(ledger: FocusCreditLedger, scopeId?: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    const next: FocusCreditLedger = {
      logged: pruneRecord(ledger.logged),
      undone: pruneRecord(ledger.undone),
    };
    localStorage.setItem(ledgerKey(scopeId), JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearFocusLedgerForSignOut(scopeId?: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(ledgerKey(scopeId));
  } catch {
    // Ignore storage errors
  }
}

export function ensureLedgerSignOutHook(): void {
  if (ledgerLifecycleWired) return;
  ledgerLifecycleWired = true;
  registerFocusLifecycleHooks({
    onBeforeStopForSignOut: () => clearFocusLedgerForSignOut(),
  });
}

/**
 * Returns active (non-archived) Duration goals eligible for focus time credit.
 * Strictly excludes Completion, Quantity, Consistency, and archived goals.
 */
export function eligibleDurationGoals(data: Goals): Goal[] {
  return data.goals.filter((g) => !g.archived && g.method === "Duration");
}

export type DurationGoalResolution = {
  eligible: Goal[];
  scopedEligible: Goal[];
  preselectedGoalId: string;
  ambiguous: boolean;
  /** True when the linked context pointed to a non-Duration or archived goal. */
  contextExcludedReason?: "archived" | "wrong_method";
};

/**
 * Resolves eligible Duration goals from surrounding task/category context.
 * Preselects only when unambiguous; otherwise offers chooser or unlinked.
 */
export function resolveDurationGoalContext(
  data: Goals,
  context?: FocusSessionContext,
): DurationGoalResolution {
  const eligible = eligibleDurationGoals(data);

  let contextExcludedReason: "archived" | "wrong_method" | undefined;
  if (context?.goalId) {
    const exact = data.goals.find((g) => g.id === context.goalId);
    if (exact) {
      if (exact.archived) {
        contextExcludedReason = "archived";
      } else if (exact.method !== "Duration") {
        contextExcludedReason = "wrong_method";
      } else {
        return {
          eligible,
          scopedEligible: [exact],
          preselectedGoalId: exact.id,
          ambiguous: false,
        };
      }
    }
  }

  const scopedEligible = context?.categoryId
    ? eligible.filter((g) => g.categoryId === context.categoryId)
    : eligible;

  if (scopedEligible.length === 1) {
    return {
      eligible,
      scopedEligible,
      preselectedGoalId: scopedEligible[0].id,
      ambiguous: false,
      contextExcludedReason,
    };
  }

  if (eligible.length === 1 && !context?.categoryId) {
    return {
      eligible,
      scopedEligible: eligible,
      preselectedGoalId: eligible[0].id,
      ambiguous: false,
      contextExcludedReason,
    };
  }

  return {
    eligible,
    scopedEligible: scopedEligible.length > 0 ? scopedEligible : eligible,
    preselectedGoalId: "",
    ambiguous: eligible.length > 1 || (Boolean(context?.categoryId) && scopedEligible.length === 0 && eligible.length > 0),
    contextExcludedReason,
  };
}

export function convertMinutesToGoalUnit(minutes: number, goal: Goal): number {
  const unit = goal.unit.trim().toLowerCase();
  if (unit === "hour" || unit === "hours" || unit === "hr" || unit === "hrs") {
    return Math.round((minutes / 60) * 100) / 100;
  }
  return minutes;
}

/**
 * Checks whether a linked task already has a logged duration entry for this goal
 * so the UI can warn against accidental double credit.
 */
export function hasExistingTaskDurationCredit(
  data: Goals,
  goalId: string,
  taskId?: string,
  excludeEntryId?: string,
): boolean {
  if (!taskId || !goalId) return false;
  return data.entries.some(
    (entry) => entry.goalId === goalId && entry.taskId === taskId && entry.id !== excludeEntryId,
  );
}

export type LogFocusResult =
  | { status: "logged"; entryId: string; goal: Goal; minutes: number; amount: number; date: string }
  | { status: "already_logged"; entryId: string }
  | { status: "undone" }
  | { status: "too_short" }
  | { status: "invalid_goal"; message: string }
  | { status: "invalid_session" };

export function logFocusSessionToGoal(options: {
  session: FocusSession;
  goalId: string;
  scopeId?: string;
  store?: ReturnType<typeof getDefaultStore>;
  onUpdateSession?: (sessionId: string, updater: (s: FocusSession) => FocusSession) => void;
  showUndoToast?: boolean;
}): LogFocusResult {
  ensureLedgerSignOutHook();
  const { session, goalId, scopeId } = options;
  const store = options.store ?? getDefaultStore();

  if (session.status !== "completed") {
    return { status: "invalid_session" };
  }

  const elapsedMs = computeElapsedMs(session, session.completedAt ?? Date.now());
  const wholeMinutes = computeWholeMinutes(elapsedMs);
  if (wholeMinutes < 1) {
    return { status: "too_short" };
  }

  const entryId = focusEntryIdForSession(session.id);
  const ledger = readLedger(scopeId);

  // Undone sessions must never be re-credited on replay, reload, or cross-tab retry.
  if (session.undoneAt || ledger.undone[session.id]) {
    return { status: "undone" };
  }

  const data = store.get(goalsAtom);
  if (data.entries.some((e) => e.id === entryId) || session.loggedEntryId === entryId || ledger.logged[session.id]) {
    return { status: "already_logged", entryId };
  }

  // Revalidate goal eligibility at confirmation time (archived/method changes while timer ran).
  const goal = data.goals.find((g) => g.id === goalId);
  if (!goal) {
    return { status: "invalid_goal", message: "That goal was removed." };
  }
  if (goal.archived) {
    return { status: "invalid_goal", message: "That goal is archived and cannot receive new focus time." };
  }
  if (goal.method !== "Duration") {
    return { status: "invalid_goal", message: "Focus time can only be logged to Duration goals." };
  }

  const earnedDate = session.completedDateKey ?? dateKey(new Date(session.completedAt ?? Date.now()));
  const amount = convertMinutesToGoalUnit(wholeMinutes, goal);
  if (!(amount > 0)) {
    return { status: "too_short" };
  }

  const entry = {
    id: entryId,
    goalId: goal.id,
    date: earnedDate,
    amount,
    ...(session.taskId ? { taskId: session.taskId } : {}),
  };

  // Write through existing goalsAtom so localStorage persistence, dashboard,
  // heatmap, streak, history, and automatic Supabase sync all work identically.
  store.set(goalsAtom, {
    ...data,
    entries: [...data.entries, entry],
  });

  const loggedAt = Date.now();
  ledger.logged[session.id] = { entryId, goalId: goal.id, amount, date: earnedDate, at: loggedAt };
  writeLedger(ledger, scopeId);

  const updateFn =
    options.onUpdateSession ??
    ((id: string, updater: (s: FocusSession) => FocusSession) => getFocusController().updateSession(id, updater));

  updateFn(session.id, (prev) => ({
    ...prev,
    loggedEntryId: entryId,
    loggedGoalId: goal.id,
    loggedMinutes: wholeMinutes,
    loggedDateKey: earnedDate,
    loggedAt,
  }));

  if (options.showUndoToast !== false) {
    showToast(`Logged ${wholeMinutes} min to ${goal.name}`, "success", {
      action: {
        label: "Undo",
        onClick: () => {
          undoFocusSessionCredit({
            sessionId: session.id,
            scopeId,
            store,
            onUpdateSession: updateFn,
          });
        },
      },
    });
  }

  return { status: "logged", entryId, goal, minutes: wholeMinutes, amount, date: earnedDate };
}

export function undoFocusSessionCredit(options: {
  sessionId: string;
  scopeId?: string;
  store?: ReturnType<typeof getDefaultStore>;
  onUpdateSession?: (sessionId: string, updater: (s: FocusSession) => FocusSession) => void;
}): boolean {
  const { sessionId, scopeId } = options;
  const store = options.store ?? getDefaultStore();
  const entryId = focusEntryIdForSession(sessionId);
  const data = store.get(goalsAtom);
  const existed = data.entries.some((e) => e.id === entryId);

  if (existed) {
    store.set(goalsAtom, {
      ...data,
      entries: data.entries.filter((e) => e.id !== entryId),
    });
  }

  const undoneAt = Date.now();
  const ledger = readLedger(scopeId);
  delete ledger.logged[sessionId];
  ledger.undone[sessionId] = undoneAt;
  writeLedger(ledger, scopeId);

  const updateFn =
    options.onUpdateSession ??
    ((id: string, updater: (s: FocusSession) => FocusSession) => getFocusController().updateSession(id, updater));

  updateFn(sessionId, (prev) => ({
    ...prev,
    loggedEntryId: undefined,
    loggedGoalId: undefined,
    loggedMinutes: undefined,
    loggedAt: undefined,
    undoneAt,
  }));

  return existed;
}

export function isFocusSessionUndone(sessionId: string, scopeId?: string): boolean {
  return Boolean(readLedger(scopeId).undone[sessionId]);
}
