import {
  ArrowCounterClockwiseIcon,
  BellIcon,
  BellSlashIcon,
  CheckIcon,
  PauseIcon,
  PlayIcon,
  StopIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useAtomValue } from "jotai";
import { useEffect, useMemo, useRef, useState } from "react";
import { goalsAtom } from "../goals/model";
import {
  hasExistingTaskDurationCredit,
  isFocusSessionUndone,
  logFocusSessionToGoal,
  resolveDurationGoalContext,
  undoFocusSessionCredit,
} from "./goal-credit";
import {
  computeElapsedMs,
  computeProgressRatio,
  computeRemainingMs,
  computeWholeMinutes,
  formatElapsedHuman,
  formatTimerClock,
  getFocusController,
  useFocusDisplayNow,
  useFocusState,
} from "./timer-engine";
import {
  FOCUS_MAX_MINUTES,
  FOCUS_MIN_MINUTES,
  FOCUS_PRESET_MINUTES,
  parseDurationInput,
  type FocusSessionContext,
} from "./types";
import "./focus.css";

type PomodoroCardProps = {
  context?: FocusSessionContext;
  inSheet?: boolean;
  onDismissCard?: () => void;
};

export function PomodoroCard({ context, inSheet = false, onDismissCard }: PomodoroCardProps) {
  const controller = getFocusController();
  const { session, prefs } = useFocusState();
  const goalsData = useAtomValue(goalsAtom);
  const isRunning = session?.status === "running";
  const now = useFocusDisplayNow(Boolean(isRunning));

  const [selectedMinutes, setSelectedMinutes] = useState<number>(prefs.lastDurationMinutes);
  const [customText, setCustomText] = useState<string>(() =>
    FOCUS_PRESET_MINUTES.includes(prefs.lastDurationMinutes as 25 | 45 | 60) ? "" : String(prefs.lastDurationMinutes),
  );
  const [validationError, setValidationError] = useState<string>("");
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [logError, setLogError] = useState("");
  const prevStatusRef = useRef<string | null>(session?.status ?? null);

  // Resolve eligible Duration goals from session context (or idle card context)
  const activeContext = session ?? context;
  const resolution = useMemo(
    () => resolveDurationGoalContext(goalsData, activeContext),
    [goalsData, activeContext],
  );
  const [chosenGoalId, setChosenGoalId] = useState<string>(() => resolution.preselectedGoalId);
  const lastSessionIdRef = useRef<string | null>(session?.id ?? null);

  useEffect(() => {
    const sid = session?.id ?? null;
    if (sid !== lastSessionIdRef.current) {
      lastSessionIdRef.current = sid;
      setChosenGoalId(resolution.preselectedGoalId);
      setLogError("");
    } else if (!chosenGoalId && resolution.preselectedGoalId && !resolution.ambiguous) {
      setChosenGoalId(resolution.preselectedGoalId);
    }
  }, [session?.id, resolution.preselectedGoalId, resolution.ambiguous, chosenGoalId]);

  // Sync preferred duration when idle and prefs change externally
  useEffect(() => {
    if (!session) {
      setSelectedMinutes(prefs.lastDurationMinutes);
      setCustomText(
        FOCUS_PRESET_MINUTES.includes(prefs.lastDurationMinutes as 25 | 45 | 60)
          ? ""
          : String(prefs.lastDurationMinutes),
      );
    }
  }, [prefs.lastDurationMinutes, session]);

  // Announce meaningful state transitions ONLY (never tick updates)
  useEffect(() => {
    const nextStatus = session?.status ?? null;
    const prevStatus = prevStatusRef.current;
    prevStatusRef.current = nextStatus;
    if (prevStatus === nextStatus) return;

    if (nextStatus === "running" && prevStatus === null) {
      setAnnouncement(`Focus session started for ${session?.plannedMinutes ?? 25} minutes.`);
    } else if (nextStatus === "paused") {
      setAnnouncement("Focus session paused.");
    } else if (nextStatus === "running" && prevStatus === "paused") {
      setAnnouncement("Focus session resumed.");
    } else if (nextStatus === "completed") {
      setAnnouncement("Focus session complete.");
    }
    if (nextStatus !== "running" && nextStatus !== "paused") {
      setConfirmCancel(false);
    }
  }, [session?.status, session?.plannedMinutes]);

  const handleSelectPreset = (minutes: number) => {
    setSelectedMinutes(minutes);
    setCustomText("");
    setValidationError("");
    controller.setPreferredDuration(minutes);
  };

  const handleCustomChange = (raw: string) => {
    setCustomText(raw);
    if (!raw.trim()) {
      setValidationError("");
      return;
    }
    const parsed = parseDurationInput(raw);
    if (parsed === null) {
      setValidationError(`Enter whole minutes (${FOCUS_MIN_MINUTES}–${FOCUS_MAX_MINUTES}).`);
      return;
    }
    setValidationError("");
    setSelectedMinutes(parsed);
    controller.setPreferredDuration(parsed);
  };

  const handleStart = () => {
    let duration = selectedMinutes;
    if (customText.trim()) {
      const parsed = parseDurationInput(customText);
      if (parsed === null) {
        setValidationError(`Enter whole minutes (${FOCUS_MIN_MINUTES}–${FOCUS_MAX_MINUTES}).`);
        return;
      }
      duration = parsed;
    }
    setValidationError("");
    controller.start(duration, context);
  };

  const cardClass = inSheet ? "sp-focus-card sp-focus-in-sheet" : "sp-focus-card";
  const isCustomActive = customText.trim().length > 0;
  const linkedGoal = goalsData.goals.find((g) => g.id === (session?.goalId ?? resolution.preselectedGoalId));

  // Running or Paused View
  if (session && (session.status === "running" || session.status === "paused")) {
    const remainingMs = computeRemainingMs(session, now);
    const elapsedMs = computeElapsedMs(session, now);
    const progressRatio = computeProgressRatio(session, now);
    const clockText = formatTimerClock(remainingMs);
    const statusLabel = session.status === "running" ? "Focusing" : "Paused";

    return (
      <div className={cardClass} data-focus-state={session.status}>
        <div className="sp-focus-top">
          <span className="sp-focus-meta">
            <span className="sp-focus-dot" data-status={session.status} aria-hidden="true" />
            <span>{statusLabel}</span>
            <span className="sp-focus-context">
              · {session.plannedMinutes} min
              {linkedGoal && !linkedGoal.archived && linkedGoal.method === "Duration" ? ` · ${linkedGoal.name}` : ""}
            </span>
          </span>
          <div className="sp-focus-actions">
            <button
              type="button"
              className="sp-focus-btn sp-focus-btn-icon sp-focus-btn-quiet"
              aria-label={prefs.chimeEnabled ? "Completion chime on" : "Completion chime off"}
              aria-pressed={prefs.chimeEnabled}
              title={prefs.chimeEnabled ? "Chime on" : "Chime off"}
              onClick={() => controller.setChimeEnabled(!prefs.chimeEnabled)}
            >
              {prefs.chimeEnabled ? <BellIcon size={16} /> : <BellSlashIcon size={16} />}
            </button>
          </div>
        </div>

        <div className="sp-focus-readout-row">
          <span className="sp-focus-clock" data-testid="focus-clock">
            {clockText}
          </span>
          <span className="sp-focus-sub">{formatElapsedHuman(elapsedMs)} elapsed</span>
        </div>

        <div
          className="sp-focus-track"
          role="progressbar"
          aria-label="Focus session progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progressRatio * 100)}
        >
          <div className="sp-focus-fill" style={{ transform: `scaleX(${progressRatio})` }} />
        </div>

        {confirmCancel ? (
          <fieldset className="sp-focus-confirm" aria-label="Confirm discard session">
            <span>Discard this session without logging?</span>
            <div className="sp-focus-confirm-actions">
              <button
                type="button"
                className="sp-focus-btn sp-focus-btn-danger"
                onClick={() => {
                  setConfirmCancel(false);
                  controller.cancel();
                }}
              >
                Discard
              </button>
              <button type="button" className="sp-focus-btn" onClick={() => setConfirmCancel(false)}>
                Keep
              </button>
            </div>
          </fieldset>
        ) : (
          <div className="sp-focus-actions">
            {session.status === "running" ? (
              <button type="button" className="sp-focus-btn sp-focus-btn-primary" onClick={() => controller.pause()}>
                <PauseIcon size={15} weight="fill" />
                Pause
              </button>
            ) : (
              <button type="button" className="sp-focus-btn sp-focus-btn-primary" onClick={() => controller.resume()}>
                <PlayIcon size={15} weight="fill" />
                Resume
              </button>
            )}
            <button type="button" className="sp-focus-btn" onClick={() => controller.finishEarly()}>
              <CheckIcon size={15} />
              Finish
            </button>
            <button
              type="button"
              className="sp-focus-btn sp-focus-btn-quiet sp-focus-spacer"
              onClick={() => setConfirmCancel(true)}
            >
              <StopIcon size={15} />
              Cancel
            </button>
          </div>
        )}
        <span className="sp-focus-sr" role="status" aria-live="polite" aria-atomic="true">
          {announcement}
        </span>
      </div>
    );
  }

  // Completed Summary View
  if (session && session.status === "completed") {
    const elapsedMs = computeElapsedMs(session, session.completedAt ?? now);
    const wholeMinutes = computeWholeMinutes(elapsedMs);
    const loggedGoal = session.loggedGoalId ? goalsData.goals.find((g) => g.id === session.loggedGoalId) : undefined;
    const isLogged = Boolean(
      session.loggedEntryId && goalsData.entries.some((e) => e.id === session.loggedEntryId),
    );
    const isUndone = Boolean(session.undoneAt || isFocusSessionUndone(session.id));
    const hasTaskCredit =
      Boolean(chosenGoalId) &&
      hasExistingTaskDurationCredit(goalsData, chosenGoalId, session.taskId, session.loggedEntryId);

    const handleLog = () => {
      if (!chosenGoalId) return;
      setLogError("");
      const result = logFocusSessionToGoal({ session, goalId: chosenGoalId });
      if (result.status === "invalid_goal") {
        setLogError(result.message);
      } else if (result.status === "too_short") {
        setLogError("Sessions under 1 minute are not logged.");
      } else if (result.status === "undone") {
        setLogError("This session's entry was undone and will not be re-logged.");
      }
    };

    const handleUndo = () => {
      setLogError("");
      undoFocusSessionCredit({ sessionId: session.id });
    };

    return (
      <div className={cardClass} data-focus-state="completed">
        <div className="sp-focus-summary">
          <div className="sp-focus-summary-head">
            <span className="sp-focus-summary-title">
              {session.endedEarly ? "Session ended early" : "Session complete"}
            </span>
            <span className="sp-focus-summary-elapsed" data-testid="focus-elapsed-summary">
              {formatElapsedHuman(elapsedMs)}
            </span>
          </div>
          <span className="sp-focus-sub">
            Planned {session.plannedMinutes} min{session.completedDateKey ? ` · ${session.completedDateKey}` : ""}
          </span>
        </div>

        <div className="sp-focus-log-box">
          {isLogged ? (
            <div className="sp-focus-log-row">
              <span className="sp-focus-logged-badge" data-testid="focus-logged-status">
                <CheckIcon size={15} weight="bold" />
                Logged {session.loggedMinutes ?? wholeMinutes} min to {loggedGoal?.name ?? "goal"}
              </span>
              <button type="button" className="sp-focus-btn sp-focus-btn-quiet" onClick={handleUndo}>
                <ArrowCounterClockwiseIcon size={14} />
                Undo
              </button>
            </div>
          ) : isUndone ? (
            <p className="sp-focus-note">Goal entry undone for this session.</p>
          ) : wholeMinutes < 1 ? (
            <p className="sp-focus-note">Under 1 minute — no goal time to log.</p>
          ) : resolution.eligible.length === 0 ? (
            <p className="sp-focus-note">
              {resolution.contextExcludedReason === "wrong_method"
                ? "The linked goal isn't tracked by Duration."
                : resolution.contextExcludedReason === "archived"
                  ? "The linked goal is archived."
                  : "No active Duration goals to log to."}
            </p>
          ) : (
            <>
              <div className="sp-focus-log-row">
                <select
                  aria-label="Duration goal"
                  className="sp-focus-select"
                  value={chosenGoalId}
                  onChange={(e) => {
                    setChosenGoalId(e.target.value);
                    setLogError("");
                  }}
                >
                  <option value="">No goal</option>
                  {resolution.eligible.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name} ({g.unit})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="sp-focus-btn sp-focus-btn-primary"
                  disabled={!chosenGoalId}
                  onClick={handleLog}
                >
                  <CheckIcon size={15} />
                  Log {wholeMinutes} min
                </button>
              </div>
              {hasTaskCredit && (
                <p className="sp-focus-note">
                  Time is already logged for this task — confirm only to add separate focus time.
                </p>
              )}
              {logError && (
                <p className="sp-focus-error" role="alert">
                  {logError}
                </p>
              )}
            </>
          )}
        </div>

        <div className="sp-focus-actions">
          <button
            type="button"
            className="sp-focus-btn"
            onClick={() => controller.dismissCompleted()}
          >
            New session
          </button>
          <button
            type="button"
            className="sp-focus-btn sp-focus-btn-quiet sp-focus-spacer"
            onClick={() => {
              controller.dismissCompleted();
              onDismissCard?.();
            }}
          >
            <XIcon size={15} />
            Dismiss
          </button>
        </div>
        <span className="sp-focus-sr" role="status" aria-live="polite" aria-atomic="true">
          {announcement}
        </span>
      </div>
    );
  }

  // Idle / Setup View
  return (
    <div className={cardClass} data-focus-state="idle">
      <fieldset className="sp-focus-presets" aria-label="Focus duration">
        {FOCUS_PRESET_MINUTES.map((minutes) => (
          <button
            key={minutes}
            type="button"
            className="sp-focus-pill"
            aria-pressed={!isCustomActive && selectedMinutes === minutes}
            onClick={() => handleSelectPreset(minutes)}
          >
            {minutes}m
          </button>
        ))}
        <label className="sp-focus-custom-wrap" data-active={isCustomActive}>
          <input
            type="text"
            inputMode="numeric"
            aria-label="Custom minutes"
            placeholder="Custom"
            className="sp-focus-custom-input"
            value={customText}
            onChange={(e) => handleCustomChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleStart();
              }
            }}
          />
          <span>min</span>
        </label>
      </fieldset>

      {validationError && (
        <p className="sp-focus-error" role="alert">
          {validationError}
        </p>
      )}

      <div className="sp-focus-actions">
        <button
          type="button"
          className="sp-focus-btn sp-focus-btn-primary"
          disabled={Boolean(validationError)}
          onClick={handleStart}
        >
          <PlayIcon size={15} weight="fill" />
          Start {selectedMinutes}m
        </button>
        <button
          type="button"
          className="sp-focus-btn sp-focus-btn-icon sp-focus-btn-quiet sp-focus-spacer"
          aria-label={prefs.chimeEnabled ? "Completion chime on" : "Completion chime off"}
          aria-pressed={prefs.chimeEnabled}
          title={prefs.chimeEnabled ? "Completion chime on" : "Completion chime off"}
          onClick={() => controller.setChimeEnabled(!prefs.chimeEnabled)}
        >
          {prefs.chimeEnabled ? <BellIcon size={16} /> : <BellSlashIcon size={16} />}
        </button>
      </div>
      <span className="sp-focus-sr" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
    </div>
  );
}
