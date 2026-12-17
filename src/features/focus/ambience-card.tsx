import { PauseIcon, PlayIcon, SpeakerHighIcon, SpeakerSlashIcon, StopIcon } from "@phosphor-icons/react";
import { useEffect, useId, useState } from "react";
import { haptic } from "../../utils/haptics";
import {
  AMBIENCE_SOUNDS,
  getAmbienceController,
  soundLabel,
  useAmbienceState,
} from "./ambience-engine";
import type { AmbienceSoundId } from "./types";
import "./focus.css";

type AmbienceCardProps = {
  /** When "rain", focuses directly on Rain with an optional switcher; when undefined, shows full sound picker. */
  presetSound?: AmbienceSoundId;
  inSheet?: boolean;
};

export function AmbienceCard({ presetSound, inSheet = false }: AmbienceCardProps) {
  const controller = getAmbienceController();
  const state = useAmbienceState();
  const volumeId = useId();
  const [showPicker, setShowPicker] = useState(!presetSound);

  // If opened as /rain while stopped, align selected sound to rain (never auto-plays!)
  useEffect(() => {
    if (presetSound && state.status === "stopped" && state.sound !== presetSound) {
      void controller.selectSound(presetSound, { internal: true });
    }
  }, [presetSound, state.status, state.sound, controller]);

  const isPlaying = state.status === "playing";
  const isLoading = state.status === "loading";
  const isActive = isPlaying || state.status === "paused";
  const volumePercent = Math.round(state.volume * 100);
  const currentName = soundLabel(state.sound);

  return (
    <div
      className={inSheet ? "sp-focus-card sp-focus-in-sheet" : "sp-focus-card"}
      data-ambience-state={state.status}
    >
      <div className="sp-focus-top">
        <span className="sp-focus-meta">
          <span
            className="sp-focus-dot"
            data-status={isPlaying ? "running" : state.status === "paused" ? "paused" : "idle"}
            aria-hidden="true"
          />
          <span>{currentName}</span>
          <span className="sp-focus-context">
            · {isPlaying ? "Playing" : isLoading ? "Preparing…" : state.status === "paused" ? "Paused" : "Ready"}
          </span>
        </span>
        {presetSound && (
          <button
            type="button"
            className="sp-focus-btn sp-focus-btn-quiet"
            onClick={() => setShowPicker((prev) => !prev)}
          >
            {showPicker ? "Hide sounds" : "Sounds"}
          </button>
        )}
      </div>

      {showPicker && (
        <fieldset className="sp-focus-presets" aria-label="Ambient sound">
          {AMBIENCE_SOUNDS.map((option) => (
            <button
              key={option.id}
              type="button"
              className="sp-focus-pill"
              aria-pressed={state.sound === option.id}
              title={option.description}
              onClick={() => {
                haptic("selection");
                void controller.selectSound(option.id);
              }}
            >
              {option.name}
            </button>
          ))}
        </fieldset>
      )}

      <div className="sp-ambience-controls">
        <button
          type="button"
          className="sp-focus-btn sp-focus-btn-primary"
          disabled={isLoading}
          onClick={() => {
            haptic("medium");
            void controller.toggle(presetSound && !isActive ? presetSound : undefined);
          }}
        >
          {isPlaying ? <PauseIcon size={15} weight="fill" /> : <PlayIcon size={15} weight="fill" />}
          {isPlaying ? "Pause" : isLoading ? "Starting…" : "Play"}
        </button>

        {isActive && (
          <button
            type="button"
            className="sp-focus-btn"
            onClick={() => {
              haptic("light");
              controller.stop();
            }}
          >
            <StopIcon size={15} />
            Stop
          </button>
        )}

        <div className="sp-ambience-volume">
          <label htmlFor={volumeId} className="sp-ambience-vol-label">
            {volumePercent === 0 ? (
              <SpeakerSlashIcon size={15} aria-hidden="true" />
            ) : (
              <SpeakerHighIcon size={15} aria-hidden="true" />
            )}
            <span className="sp-focus-sr">Volume</span>
          </label>
          <input
            id={volumeId}
            type="range"
            min={0}
            max={100}
            step={1}
            value={volumePercent}
            aria-label="Ambience volume"
            aria-valuetext={`${volumePercent}%`}
            className="sp-ambience-slider"
            onChange={(e) => controller.setVolume(Number(e.target.value) / 100)}
          />
          <span className="sp-ambience-vol-value" aria-hidden="true">
            {volumePercent}%
          </span>
        </div>
      </div>

      {state.error && (
        <p className="sp-focus-error" role="alert">
          {state.error}
        </p>
      )}
    </div>
  );
}
