"use client";

import { useState, useEffect, useRef } from "react";
import { haptic } from "../../utils/haptics";

export const HoursDisplay = ({ dateKey, onOpen }: { dateKey?: string; onOpen?: () => void }) => {
  const [showTooltip, setShowTooltip] = useState(false);
  const [hoveredHour, setHoveredHour] = useState<string | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);

  const now = new Date();
  const currentHour = now.getHours();
  const minutesElapsed = currentHour * 60 + now.getMinutes();
  const dayPct = Math.round((minutesElapsed / 1440) * 100);

  const formattedToday = (dateKey ? new Date(dateKey + "T12:00:00") : now).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });

  // Calculate hours remaining in the day
  const hoursRemaining = 24 - currentHour - 1;
  const minutesRemaining = 60 - now.getMinutes();

  // Generate array of all hours in the day
  const hoursArray = Array.from({ length: 24 }, (_, i) => ({
    hour: i,
    current: i === currentHour,
    past: i < currentHour,
  }));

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

  const formatHour = (hour: number): string => `${hour.toString().padStart(2, "0")}:00`;

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => {
          haptic("light");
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
        className={`absolute right-0 bottom-full mb-2.5 w-[216px] rounded-[14px] border border-[var(--sp-border-strong)] bg-[color-mix(in_srgb,var(--sp-menu)_95%,transparent)] p-4 text-[var(--sp-text)] shadow-[var(--sp-shadow-menu)] backdrop-blur-xl transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.22,1.12,0.36,1)] select-none ${
          showTooltip
            ? "pointer-events-auto translate-y-0 scale-100 opacity-100"
            : "pointer-events-none translate-y-2 scale-[0.96] opacity-0"
        }`}
        style={{
          maxWidth: "min(360px, calc(100vw - 24px))",
          maxHeight: "min(520px, calc(var(--sp-app-height, 100dvh) - 80px))",
        }}
        onMouseLeave={() => setShowTooltip(false)}
      >
        <div className="mb-2.5 flex items-baseline justify-between gap-2 text-xs tabular-nums">
          <span className="font-semibold text-[var(--sp-text)]">
            {hoursRemaining > 0 ? `${hoursRemaining}h ${minutesRemaining}m left` : `${minutesRemaining}m left`}
          </span>
          <span className="font-medium text-[var(--sp-text-muted)]">{dayPct}%</span>
        </div>
        <div className="mb-3 h-1 w-full overflow-hidden rounded-full bg-[var(--sp-hover)]">
          <div
            className="h-full rounded-full bg-[var(--sp-accent)] transition-[width] duration-300"
            style={{ width: `${dayPct}%` }}
          />
        </div>
        <div
          className="mx-auto grid"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(6, 1fr)",
            gridTemplateRows: "repeat(4, 1fr)",
            columnGap: "14px",
            rowGap: "12px",
            justifyItems: "center",
            padding: "4px 2px",
          }}
        >
          {hoursArray.map((hour) => (
            // biome-ignore lint/a11y/noStaticElementInteractions: hour dots need hover events
            <div
              key={hour.hour}
              className={`group relative rounded-full transition-transform duration-150 hover:z-10 hover:scale-150 ${
                hour.current
                  ? "size-[7px] bg-[var(--sp-accent)] ring-4 ring-[var(--sp-accent-soft)]"
                  : hour.past
                    ? "size-[5px] bg-[var(--sp-text)] opacity-80"
                    : "size-[5px] bg-[var(--sp-border-strong)]"
              }`}
              onMouseEnter={() => setHoveredHour(formatHour(hour.hour))}
              onMouseLeave={() => setHoveredHour(null)}
            >
              <div
                className={`pointer-events-none absolute bottom-full left-1/2 mb-1.5 -translate-x-1/2 rounded-[6px] border border-[var(--sp-border)] bg-[var(--sp-elevated)] px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-[var(--sp-text)] tabular-nums shadow-[var(--sp-shadow-subtle)] transition-all duration-150 ease-out ${
                  hoveredHour === formatHour(hour.hour)
                    ? "translate-y-0 scale-100 opacity-100"
                    : "translate-y-1 scale-95 opacity-0"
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
