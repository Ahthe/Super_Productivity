import { useState } from "react";
import { haptic } from "../../utils/haptics";
import { Sheet } from "../goals/goals-dialog";
import { AmbienceCard } from "./ambience-card";
import { DeepWorkCard } from "./deepwork-card";
import { PomodoroCard } from "./pomodoro-card";
import { useFocusState } from "./timer-engine";

type FocusSheetProps = {
  close: () => void;
  sourcePageId?: string;
  initialMode?: "pomodoro" | "deepwork";
};

export function FocusSheet({ close, sourcePageId, initialMode = "pomodoro" }: FocusSheetProps) {
  const { session } = useFocusState();
  const [mode, setMode] = useState<"pomodoro" | "deepwork">(initialMode);
  const context = sourcePageId ? { sourcePageId } : undefined;

  return (
    <Sheet title="Focus" close={close}>
      <div className="sp-focus-sheet-body">
        {!session && (
          <fieldset className="sp-focus-sheet-tabs" aria-label="Focus mode">
            <button
              type="button"
              className="sp-focus-sheet-tab"
              aria-pressed={mode === "pomodoro"}
              onClick={() => {
                haptic("selection");
                setMode("pomodoro");
              }}
            >
              Pomodoro
            </button>
            <button
              type="button"
              className="sp-focus-sheet-tab"
              aria-pressed={mode === "deepwork"}
              onClick={() => {
                haptic("selection");
                setMode("deepwork");
              }}
            >
              Deep Work
            </button>
          </fieldset>
        )}
        {!session && mode === "deepwork" ? (
          <DeepWorkCard context={context} inSheet onDismissCard={close} />
        ) : (
          <PomodoroCard context={context} inSheet onDismissCard={close} />
        )}
        <div className="sp-focus-sheet-divider" aria-hidden="true" />
        <span className="sp-focus-sheet-section-label">Ambience</span>
        <AmbienceCard inSheet />
      </div>
    </Sheet>
  );
}
