import { PlayIcon } from "@phosphor-icons/react";
import { useAtomValue } from "jotai";
import { useMemo, useState } from "react";
import { showToast } from "../../utils/components/toast";
import { goalsAtom } from "../goals/model";
import { AMBIENCE_SOUNDS } from "./ambience-engine";
import {
  beginDeepWorkSession,
  DEEP_WORK_PRESET_MINUTES,
  readDeepWorkConfig,
  type DeepWorkAmbienceChoice,
} from "./deepwork";
import { resolveDurationGoalContext } from "./goal-credit";
import { PomodoroCard } from "./pomodoro-card";
import { useFocusState } from "./timer-engine";
import {
  FOCUS_MAX_MINUTES,
  FOCUS_MIN_MINUTES,
  isValidDurationMinutes,
  parseDurationInput,
  type FocusSessionContext,
} from "./types";
import "./focus.css";

type DeepWorkCardProps = {
  initialMinutes?: number;
  context?: FocusSessionContext;
  inSheet?: boolean;
  onDismissCard?: () => void;
};

export function DeepWorkCard({ initialMinutes, context, inSheet = false, onDismissCard }: DeepWorkCardProps) {
  const { session } = useFocusState();
  const goalsData = useAtomValue(goalsAtom);
  const saved = useMemo(() => readDeepWorkConfig(), []);
  const resolution = useMemo(() => resolveDurationGoalContext(goalsData, context), [goalsData, context]);

  const startMinutes = isValidDurationMinutes(initialMinutes) ? initialMinutes : saved.durationMinutes;
  const [durationMinutes, setDurationMinutes] = useState<number>(startMinutes);
  const [customText, setCustomText] = useState<string>(() =>
    DEEP_WORK_PRESET_MINUTES.includes(startMinutes as 45 | 60 | 90) ? "" : String(startMinutes),
  );
  const [ambience, setAmbience] = useState<DeepWorkAmbienceChoice>(saved.ambience);
  const [enableFocusMode, setEnableFocusMode] = useState<boolean>(saved.enableFocusMode);
  const [goalId, setGoalId] = useState<string>(() => {
    if (resolution.preselectedGoalId) return resolution.preselectedGoalId;
    if (saved.goalId && resolution.eligible.some((g) => g.id === saved.goalId)) return saved.goalId;
    return "";
  });
  const [validationError, setValidationError] = useState("");
  const [starting, setStarting] = useState(false);

  // If a session is already running, paused, or completed, show the live session card
  // instead of allowing a second overlapping session to start.
  if (session) {
    return <PomodoroCard context={context} inSheet={inSheet} onDismissCard={onDismissCard} />;
  }

  const handlePreset = (minutes: number) => {
    setDurationMinutes(minutes);
    setCustomText("");
    setValidationError("");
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
    setDurationMinutes(parsed);
  };

  const handleBegin = async () => {
    let targetMinutes = durationMinutes;
    if (customText.trim()) {
      const parsed = parseDurationInput(customText);
      if (parsed === null) {
        setValidationError(`Enter whole minutes (${FOCUS_MIN_MINUTES}–${FOCUS_MAX_MINUTES}).`);
        return;
      }
      targetMinutes = parsed;
    }
    setValidationError("");
    setStarting(true);
    try {
      const result = await beginDeepWorkSession({
        config: {
          durationMinutes: targetMinutes,
          ambience,
          enableFocusMode,
          goalId: goalId || undefined,
        },
        context,
      });
      if (result.audioWarning) {
        showToast(result.audioWarning, "info");
      }
    } finally {
      setStarting(false);
    }
  };

  const isCustomActive = customText.trim().length > 0;
  const cardClass = inSheet ? "sp-focus-card sp-focus-in-sheet" : "sp-focus-card";

  return (
    <div className={cardClass} data-deepwork-state="setup">
      <div className="sp-dw-row">
        <span className="sp-dw-label">Duration</span>
        <fieldset className="sp-focus-presets" aria-label="Deep Work duration">
          {DEEP_WORK_PRESET_MINUTES.map((minutes) => (
            <button
              key={minutes}
              type="button"
              className="sp-focus-pill"
              aria-pressed={!isCustomActive && durationMinutes === minutes}
              onClick={() => handlePreset(minutes)}
            >
              {minutes}m
            </button>
          ))}
          <label className="sp-focus-custom-wrap" data-active={isCustomActive}>
            <input
              type="text"
              inputMode="numeric"
              aria-label="Custom Deep Work minutes"
              placeholder="Custom"
              className="sp-focus-custom-input"
              value={customText}
              onChange={(e) => handleCustomChange(e.target.value)}
            />
            <span>min</span>
          </label>
        </fieldset>
      </div>

      <div className="sp-dw-row">
        <span className="sp-dw-label">Ambience</span>
        <fieldset className="sp-focus-presets" aria-label="Deep Work ambience">
          <button
            type="button"
            className="sp-focus-pill"
            aria-pressed={ambience === "off"}
            onClick={() => setAmbience("off")}
          >
            Off
          </button>
          {AMBIENCE_SOUNDS.map((sound) => (
            <button
              key={sound.id}
              type="button"
              className="sp-focus-pill"
              aria-pressed={ambience === sound.id}
              onClick={() => setAmbience(sound.id)}
            >
              {sound.name}
            </button>
          ))}
        </fieldset>
      </div>

      <div className="sp-dw-footer-options">
        {resolution.eligible.length > 0 && (
          <select
            aria-label="Deep Work Duration goal"
            className="sp-focus-select"
            value={goalId}
            onChange={(e) => setGoalId(e.target.value)}
          >
            <option value="">No goal linked</option>
            {resolution.eligible.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name} ({g.unit})
              </option>
            ))}
          </select>
        )}

        <label className="sp-dw-check">
          <input
            type="checkbox"
            checked={enableFocusMode}
            onChange={(e) => setEnableFocusMode(e.target.checked)}
          />
          <span>Focus Mode</span>
        </label>
      </div>

      {validationError && (
        <p className="sp-focus-error" role="alert">
          {validationError}
        </p>
      )}

      <div className="sp-focus-actions">
        <button
          type="button"
          className="sp-focus-btn sp-focus-btn-primary"
          disabled={starting || Boolean(validationError)}
          onClick={() => void handleBegin()}
        >
          <PlayIcon size={15} weight="fill" />
          {starting ? "Starting…" : `Begin ${durationMinutes}m`}
        </button>
      </div>
    </div>
  );
}
