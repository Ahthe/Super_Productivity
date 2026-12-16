"use client";

import { useState, useEffect, useRef } from "react";
import { useTheme } from "../../utils/hooks/use-theme";

export const HoursDisplay = ({ dateKey, onOpen }: { dateKey?: string; onOpen?: () => void }) => {
  const [showTooltip, setShowTooltip] = useState(false);
  const [hoveredHour, setHoveredHour] = useState<string | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const { isDarkMode } = useTheme();

  const now = new Date();
  const currentHour = now.getHours();

  const formattedToday = (dateKey ? new Date(dateKey + "T12:00:00") : now).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });

  // Calculate hours remaining in the day
  const hoursRemaining = 24 - currentHour - 1;
  const minutesRemaining = 60 - now.getMinutes();

  // Generate array of all hours in the day
  const hoursArray = Array.from({ length: 24 }, (_, i) => {
    return {
      hour: i,
      current: i === currentHour,
      past: i < currentHour,
    };
  });

  // Close tooltip when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (tooltipRef.current && !tooltipRef.current.contains(event.target as Node)) {
        setShowTooltip(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowTooltip(false);
    };

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  // Format hour for display
  const formatHour = (hour: number): string => {
    return `${hour.toString().padStart(2, "0")}:00`;
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => {
          setShowTooltip(false);
          onOpen?.();
        }}
        aria-label={onOpen ? `Calendar, ${formattedToday}` : undefined}
        onMouseEnter={() =>
          setShowTooltip(!dateKey || new Date(`${dateKey}T12:00:00`).toDateString() === now.toDateString())
        }
        className="sp-footer-btn tabular-nums"
      >
        {formattedToday}
      </button>

      {/* biome-ignore lint/a11y/noStaticElementInteractions: tooltip needs mouse events */}
      <div
        ref={tooltipRef}
        className={`absolute right-0 bottom-full mb-2 rounded-[var(--sp-radius-md)] border border-[var(--sp-border)] bg-[var(--sp-menu)] p-5 text-[var(--sp-text)] shadow-[var(--sp-shadow-menu)] transition-[opacity,transform] duration-200 ease-out select-none ${
          showTooltip
            ? "pointer-events-auto translate-y-0 scale-100 opacity-100"
            : "pointer-events-none translate-y-2 scale-95 opacity-0"
        }`}
        style={{
          maxWidth: "min(360px, calc(100vw - 24px))",
          maxHeight: "min(520px, calc(var(--sp-app-height, 100dvh) - 80px))",
          overflow: "hidden",
        }}
        onMouseLeave={() => setShowTooltip(false)}
      >
        <div className="mb-2 text-center text-xs font-medium text-[var(--sp-text-secondary)] tabular-nums">
          {hoursRemaining > 0 ? `${hoursRemaining}h ${minutesRemaining}m left` : "End of day"}
        </div>
        <div
          className="mx-auto grid"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(6, 1fr)",
            gridTemplateRows: "repeat(4, 1fr)",
            columnGap: "14px",
            rowGap: "14px",
            justifyItems: "center",
            padding: "10px",
          }}
        >
          {hoursArray.map((hour) => (
            // biome-ignore lint/a11y/noStaticElementInteractions: hour dots need hover events
            <div
              key={hour.hour}
              className="group relative hover:z-10 hover:scale-150"
              style={{
                width: "5px",
                height: "5px",
                background:
                  hour.past || hour.current ? (isDarkMode ? "white" : "#333333") : isDarkMode ? "#444444" : "#dddddd",
                borderRadius: "50%",
                transition: "transform 0.2s, background-color 0.2s",
              }}
              onMouseEnter={() => setHoveredHour(formatHour(hour.hour))}
              onMouseLeave={() => setHoveredHour(null)}
            >
              <div
                className={`absolute bottom-full left-1/2 mb-1 -translate-x-1/2 transform rounded bg-primary-50 px-1 py-1 text-[12px] whitespace-nowrap transition-all duration-300 ease-out dark:bg-primary-700 ${
                  hoveredHour === formatHour(hour.hour)
                    ? "translate-y-0 scale-100 opacity-100"
                    : "pointer-events-none translate-y-2 scale-95 opacity-0"
                }`}
              >
                {formatHour(hour.hour)}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
