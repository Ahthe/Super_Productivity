"use client";

import { Account } from "../sync/account";
import { useTheme } from "../../utils/hooks/use-theme";
import { usePaperMode, type PaperMode } from "../../utils/hooks/use-paper-mode";
import { useEditorWidth, type EditorWidth } from "../../utils/hooks/use-editor-width";
import { useCharCount } from "../../utils/hooks/use-char-count";
import { useWordCount } from "../../utils/hooks/use-word-count";
import { fontFamilyAtom, currentFontDisplayValueAtom, nextFontFamily } from "../../utils/hooks/use-font";
import { TEXT_SIZE_OPTIONS, useTextSize, type TextSize } from "../../utils/hooks/use-text-size";
import {
  CURSOR_COLORS,
  CURSOR_COLOR_OPTIONS,
  useCursorColor,
  type CursorColor,
} from "../../utils/hooks/use-cursor-color";
import {
  CURSOR_MOTION_OPTIONS,
  useCursorMotion,
  type CursorMotion,
} from "../../utils/hooks/use-cursor-motion";
import { useEditorMode, type EditorMode } from "../../utils/hooks/use-editor-mode";
import { type MouseEvent as ReactMouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import {
  BarbellIcon,
  CaretRightIcon,
  CaretLeftIcon,
  PlusIcon,
  ChartBarIcon,
  CalendarBlankIcon,
  TargetIcon,
  FilesIcon,
  CalendarCheckIcon,
  DownloadSimpleIcon,
  InfoIcon,
  SpeakerSlashIcon,
  TimerIcon,
} from "@phosphor-icons/react";
import { getAmbienceController, soundLabel, useAmbienceState } from "../focus/ambience-engine";
import { computeRemainingMs, formatTimerClock, useFocusDisplayNow, useFocusState } from "../focus/timer-engine";
import { COLOR_THEME, type ColorTheme } from "../../utils/theme-initializer";
import {
  CheckCircleIcon,
  SunIcon,
  MoonIcon,
  DesktopIcon,
  TextAaIcon,
  ArrowsInLineHorizontalIcon,
  ArrowsOutLineHorizontalIcon,
  PictureInPictureIcon,
} from "@phosphor-icons/react";
import { Link } from "react-router-dom";
import { taskStorage } from "../editor/tasks/task-storage";
import { snapshotStorage } from "../snapshots/snapshot-storage";
import { formatDateKey } from "../../utils/storage";
import { useTaskAutoFlush, type TaskAutoFlushMode } from "../../utils/hooks/use-task-auto-flush";
import { useFocusMode, type FocusMode } from "../../utils/hooks/use-focus-mode";
import { useAtom, useAtomValue } from "jotai";
import { pageCommands, type OpenPage } from "../pages/navigation";
import { haptic } from "../../utils/haptics";
import {
  isTouchInteraction,
  setFocusIntent,
  shouldPreserveEditorFocusOnControlMouseDown,
} from "../../utils/focus-policy";

const cx = (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(" ");

const panelClassName =
  "cosmos-menu-panel absolute bottom-full left-0 z-30 mb-2 w-[min(332px,calc(100vw-1rem))] max-w-[calc(100vw-1rem)] select-none overflow-hidden p-1.5 text-[var(--sp-text-menu)] focus:outline-none";

const rowBaseClassName =
  "group flex min-h-11 w-full items-center justify-between gap-3 rounded-[9px] px-3 py-1 text-left transition-[background-color,transform,color] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)]";

const actionRowClassName = cx(
  rowBaseClassName,
  "text-[var(--sp-text)] hover:bg-[var(--sp-hover)] active:translate-y-[1px] active:scale-[0.982] active:bg-[var(--sp-active)] focus:outline-none",
);

const staticRowClassName = cx(rowBaseClassName, "flex-wrap gap-x-2 gap-y-1.5 py-1.5 text-[var(--sp-text)] hover:bg-[var(--sp-hover)]");

const dividerClassName = "my-1.5 h-px bg-[var(--sp-border)]";

type SystemMenuProps = {
  onPage?: OpenPage;
  onOpenFocus?: () => void;
  onOpenHistoryModal?: (tabIndex: number) => void;
  onRestoreEditorFocus?: (reason?: "menu-close-keyboard" | "menu-control-change") => void;
  onBlurEditor?: () => void;
  isFloating?: boolean;
  onToggleFloat?: () => void;
  canInstallApp?: boolean;
  onInstallApp?: () => void;
  installInstructions?: string | null;
  cursorMotionControl?: ReactNode;
  onOpenChange?: (open: boolean) => void;
};

type SegmentOption<T extends string> = {
  value: T;
  label: string;
  icon?: ReactNode;
};

type MenuRowProps = {
  label: string;
  children?: ReactNode;
  icon?: ReactNode;
  pressed?: boolean;
  onClick?: () => void;
};

const preserveEditorFocusOnMouseDown = (event: ReactMouseEvent<HTMLElement>) => {
  if (!shouldPreserveEditorFocusOnControlMouseDown(event)) return;
  event.preventDefault();
};

const useTodayCompletedTasks = (menuOpen: boolean) => {
  const [todayCompletedTasks, setTodayCompletedTasks] = useState(0);

  useEffect(() => {
    const today = new Date();
    const tasksByDate = taskStorage.getByDate({
      year: today.getFullYear(),
      month: today.getMonth() + 1,
      day: today.getDate(),
    });
    setTodayCompletedTasks(tasksByDate[formatDateKey(today)]?.length ?? 0);
  }, [menuOpen]);

  return { todayCompletedTasks };
};

const useSnapshotCount = (menuOpen: boolean) => {
  const [snapshotCount, setSnapshotCount] = useState(0);

  useEffect(() => {
    setSnapshotCount(snapshotStorage.getAll().length);
  }, [menuOpen]);

  return { snapshotCount };
};

const ValueLabel = ({ children }: { children: ReactNode }) => (
  <span className="max-w-36 min-w-0 truncate font-medium text-[var(--sp-text-secondary)] text-[var(--sp-text-secondary-size)] tabular-nums">
    {children}
  </span>
);

/**
 * Isolated stats subscriber mounted ONLY when "Activity & history" is open,
 * preventing Intl.Segmenter word-counting and SystemMenu re-renders on every keystroke.
 */
const DocumentStatsRows = () => {
  const { charCount } = useCharCount();
  const { wordCount } = useWordCount();
  return (
    <>
      <StaticMenuRow label="Characters">
        <ValueLabel>{charCount > 0 ? charCount.toLocaleString() : 0}</ValueLabel>
      </StaticMenuRow>
      <StaticMenuRow label="Words">
        <ValueLabel>{wordCount > 0 ? wordCount.toLocaleString() : 0}</ValueLabel>
      </StaticMenuRow>
    </>
  );
};

const MenuRowContent = ({ label, children, icon }: Omit<MenuRowProps, "onClick" | "pressed">) => (
  <>
    <span className="min-w-0 truncate font-[450]">{label}</span>
    {children ? (
      children
    ) : (
      <span className="flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--sp-text-secondary)] transition-colors">
        {icon}
      </span>
    )}
  </>
);

const StaticMenuRow = ({ label, children, icon }: Omit<MenuRowProps, "onClick" | "pressed">) => (
  <div className={staticRowClassName}>
    <MenuRowContent label={label} icon={icon}>
      {children}
    </MenuRowContent>
  </div>
);

const ActionMenuRow = ({ label, children, icon, pressed, onClick }: MenuRowProps) => (
  <button
    type="button"
    className={actionRowClassName}
    aria-pressed={pressed}
    onMouseDown={preserveEditorFocusOnMouseDown}
    onClick={() => {
      haptic("light");
      onClick?.();
    }}
  >
    <MenuRowContent label={label} icon={icon}>
      {children}
    </MenuRowContent>
  </button>
);

const SegmentedControl = <T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  variant = "icon",
}: {
  ariaLabel: string;
  value: T;
  options: Array<SegmentOption<T>>;
  onChange: (value: T) => void;
  variant?: "icon" | "text";
}) => (
  <span
    className="sp-segmented inline-flex min-h-9 shrink-0 items-center gap-0.5 rounded-[10px] border border-[color-mix(in_srgb,var(--sp-border)_72%,transparent)] bg-[var(--sp-input-bg)] p-0.5 text-[var(--sp-text-secondary)] shadow-[var(--sp-shadow-well)]"
    title={ariaLabel}
  >
    {options.map((option) => {
      const active = option.value === value;

      return (
        <button
          type="button"
          key={option.value}
          aria-label={option.label}
          aria-pressed={active}
          className={cx(
            "flex h-8 items-center justify-center whitespace-nowrap rounded-[8px] font-medium text-[12px] leading-none transition-[background-color,color,box-shadow,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sp-focus-ring)] active:translate-y-[1px] active:scale-[0.95]",
            variant === "icon" ? "w-8" : "min-w-10 px-2.5",
            active
              ? "bg-[var(--sp-elevated)] font-semibold text-[var(--sp-text)] shadow-[var(--sp-btn-depth)]"
              : "hover:bg-[var(--sp-hover)] hover:text-[var(--sp-text)]",
          )}
          onMouseDown={preserveEditorFocusOnMouseDown}
          onClick={(event) => {
            event.stopPropagation();
            haptic("selection");
            onChange(option.value);
          }}
        >
          {variant === "icon" ? (option.icon ?? option.label) : option.label}
        </button>
      );
    })}
  </span>
);

const CursorColorControl = ({
  value,
  isDarkMode,
  onChange,
}: {
  value: CursorColor;
  isDarkMode: boolean;
  onChange: (value: CursorColor) => void;
}) => (
  <span
    className="sp-color-dots inline-flex min-h-9 shrink-0 items-center gap-0.5 rounded-[10px] border border-[color-mix(in_srgb,var(--sp-border)_72%,transparent)] bg-[var(--sp-input-bg)] p-0.5 shadow-[var(--sp-shadow-well)]"
    title="Cursor color"
  >
    {CURSOR_COLOR_OPTIONS.map((option) => {
      const active = option === value;
      const color = CURSOR_COLORS[option];

      return (
        <button
          type="button"
          key={option}
          aria-label={color.label}
          aria-pressed={active}
          className={cx(
            "flex size-8 items-center justify-center rounded-[8px] transition-[background-color,box-shadow,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sp-focus-ring)] active:translate-y-[1px] active:scale-[0.94]",
            active ? "bg-[var(--sp-elevated)] shadow-[var(--sp-btn-depth)]" : "hover:bg-[var(--sp-hover)]",
          )}
          onMouseDown={preserveEditorFocusOnMouseDown}
          onClick={(event) => {
            event.stopPropagation();
            haptic("selection");
            onChange(option);
          }}
        >
          <span
            className="size-3.5 rounded-full border border-black/15 shadow-xs transition-transform duration-150 dark:border-white/25"
            style={{
              backgroundColor: isDarkMode ? color.valueDark : color.valueLight,
              transform: active ? "scale(1.1)" : undefined,
            }}
          />
        </button>
      );
    })}
  </span>
);

const CursorMotionPreview = ({
  motion,
  color,
}: {
  motion: CursorMotion;
  color: string;
}) => {
  const caretRef = useRef<HTMLSpanElement>(null);
  const streakRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const caret = caretRef.current;
    const streak = streakRef.current;
    if (!caret || !streak) return;
    const reduced =
      typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    const effective = reduced ? "classic" : motion;
    const stops = [8, 62, 118, 62, 148];
    let idx = 0;
    let timer: number | null = null;

    const step = () => {
      const from = stops[idx];
      idx++;
      if (idx >= stops.length) return;
      const to = stops[idx];
      caret.style.transform = `translate3d(${to}px, 0, 0)`;
      if (effective === "smooth" && typeof caret.animate === "function") {
        caret.animate(
          [{ transform: `translate3d(${from}px, 0, 0)` }, { transform: `translate3d(${to}px, 0, 0)` }],
          { duration: 68, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      } else if (effective === "ninja" && typeof caret.animate === "function") {
        const dx = to - from;
        const angle = dx >= 0 ? 180 : 0;
        const len = Math.abs(dx);
        caret.animate(
          [
            { opacity: 0, offset: 0 },
            { opacity: 0, offset: 0.78 },
            { opacity: 1, offset: 1 },
          ],
          { duration: 75, easing: "linear" },
        );
        streak.style.width = `${len}px`;
        streak.animate(
          [
            { transform: `translate3d(${from}px, 0, 0) rotate(${angle}deg)`, opacity: 0, offset: 0 },
            { opacity: 0.75, offset: 0.08 },
            { opacity: 0.6, offset: 0.8 },
            { transform: `translate3d(${to}px, 0, 0) rotate(${angle}deg)`, opacity: 0.55, offset: 0.9 },
            { transform: `translate3d(${to}px, 0, 0) rotate(${angle}deg)`, opacity: 0, offset: 1 },
          ],
          { duration: 75, easing: "cubic-bezier(0.34, 1.26, 0.84, 1)" },
        );
      }
      timer = window.setTimeout(step, 260);
    };

    caret.style.transform = `translate3d(${stops[0]}px, 0, 0)`;
    timer = window.setTimeout(step, 120);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [motion]);

  return (
    <div
      aria-hidden="true"
      data-cursor-preview={motion}
      className="relative mx-2.5 mt-0.5 mb-1.5 flex h-7 items-center overflow-hidden rounded-[6px] border border-[var(--sp-border)] bg-[var(--sp-paper)] px-2 font-mono text-[11px] text-[var(--sp-text-muted)]"
    >
      <span className="tracking-wide opacity-65 select-none">write · glide · focus</span>
      <span
        ref={streakRef}
        className="pointer-events-none absolute top-1.5 left-0 h-4 rounded-[2px] opacity-0"
        style={{
          transformOrigin: "0px 50%",
          background: `linear-gradient(to right, ${color}, transparent)`,
        }}
      />
      <span
        ref={caretRef}
        className="pointer-events-none absolute top-1.5 left-0 h-4 w-[2px] rounded-[1px]"
        style={{ backgroundColor: color }}
      />
    </div>
  );
};

const FocusMenuRow = ({
  menuOpen,
  onClick,
  onStopAmbience,
}: {
  menuOpen: boolean;
  onClick: () => void;
  onStopAmbience: () => void;
}) => {
  const { session } = useFocusState();
  const ambience = useAmbienceState();
  const isRunning = menuOpen && session?.status === "running";
  const now = useFocusDisplayNow(isRunning);
  let badge: string | null = null;
  if (session?.status === "running") {
    badge = formatTimerClock(computeRemainingMs(session, now));
  } else if (session?.status === "paused") {
    badge = `Paused · ${formatTimerClock(computeRemainingMs(session, now))}`;
  } else if (session?.status === "completed") {
    badge = "Complete";
  }

  return (
    <>
      <ActionMenuRow label="Focus" onClick={onClick}>
        {badge ? (
          <ValueLabel>{badge}</ValueLabel>
        ) : (
          <TimerIcon size={16} className="shrink-0 text-[var(--sp-text-secondary)]" />
        )}
      </ActionMenuRow>
      {ambience.status === "playing" && (
        <ActionMenuRow label="Stop ambience" onClick={onStopAmbience}>
          <span className="inline-flex items-center gap-1.5 text-[var(--sp-text-secondary)] text-[var(--sp-text-secondary-size)]">
            <span>{soundLabel(ambience.sound)}</span>
            <SpeakerSlashIcon size={15} className="shrink-0" />
          </span>
        </ActionMenuRow>
      )}
    </>
  );
};

export const SystemMenu = ({
  onPage,
  onOpenFocus,
  onOpenHistoryModal,
  onRestoreEditorFocus,
  onBlurEditor,
  isFloating,
  onToggleFloat,
  canInstallApp = false,
  onInstallApp,
  installInstructions,
  cursorMotionControl,
  onOpenChange,
}: SystemMenuProps) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [section, show] = useState("");
  const [showInstallHelp, setShowInstallHelp] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const sections = ["Activity & history", "Appearance", "Preferences", "Account & sync"];

  const navigate = (name: string, focusButton = true) => {
    show(name);
    setShowInstallHelp(false);
    requestAnimationFrame(() => {
      const node = panel.current;
      if (node) {
        node.scrollTop = 0;
        if (focusButton && !isTouchInteraction()) {
          const target =
            !name && section ? node.querySelector<HTMLButtonElement>(`[data-forward="${section}"] button`) : null;
          (target ?? node.querySelector<HTMLButtonElement>("button"))?.focus({ preventScroll: true });
        }
      }
    });
  };

  useEffect(() => {
    onOpenChange?.(menuOpen);
  }, [menuOpen, onOpenChange]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDismiss = () => {
      setMenuOpen(false);
      show("");
      setShowInstallHelp(false);
    };
    window.addEventListener("sp-dismiss-transient", onDismiss);
    return () => window.removeEventListener("sp-dismiss-transient", onDismiss);
  }, [menuOpen]);

  // Allow external shortcuts (e.g. Batcat footer button) to open a specific System section
  useEffect(() => {
    const onOpenSection = (event: Event) => {
      const targetSection = (event as CustomEvent<string>).detail ?? "";
      if (isTouchInteraction()) {
        onBlurEditor?.();
      }
      setMenuOpen(true);
      navigate(targetSection, !isTouchInteraction());
    };
    window.addEventListener("sp-open-system-section", onOpenSection);
    return () => window.removeEventListener("sp-open-system-section", onOpenSection);
  }, [onBlurEditor]);

  useEffect(() => {
    if (!menuOpen) return;
    const key = (e: KeyboardEvent) => {
      // Only intercept Escape / ArrowLeft when no modal dialog is stacked above the System menu
      if (document.querySelector("dialog[open]") || document.querySelector('[role="dialog"]')) return;
      const target = e.target as HTMLElement | null;
      const inField =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement;
      if (e.key === "Escape" || (!inField && e.key === "ArrowLeft" && section && panel.current?.contains(target))) {
        e.preventDefault();
        e.stopPropagation();
        if (section) navigate("");
        else {
          setMenuOpen(false);
          onRestoreEditorFocus?.("menu-close-keyboard");
        }
      }
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [menuOpen, section, onRestoreEditorFocus]);

  const { theme, setTheme, isDarkMode } = useTheme();
  const { paperMode, setPaperMode } = usePaperMode();
  const [fontFamily, setFontFamily] = useAtom(fontFamilyAtom);
  const currentFontDisplayValue = useAtomValue(currentFontDisplayValueAtom);
  const { textSize, setTextSize } = useTextSize();
  const { editorMode, setSingleMode, setMultiMode } = useEditorMode();
  const { editorWidth, setNormalWidth, setWideWidth } = useEditorWidth();
  const { cursorColor, setCursorColor } = useCursorColor();
  const { cursorMotion, setCursorMotion } = useCursorMotion();
  const { todayCompletedTasks } = useTodayCompletedTasks(menuOpen);
  const { snapshotCount } = useSnapshotCount(menuOpen);
  const { taskAutoFlushMode, setTaskAutoFlushMode } = useTaskAutoFlush();
  const { focusMode, setFocusMode } = useFocusMode();

  const themeOptions: Array<SegmentOption<ColorTheme>> = [
    { value: COLOR_THEME.LIGHT, label: "Light", icon: <SunIcon className="size-4" weight="regular" /> },
    { value: COLOR_THEME.DARK, label: "Dark", icon: <MoonIcon className="size-4" weight="regular" /> },
    { value: COLOR_THEME.SYSTEM, label: "System", icon: <DesktopIcon className="size-4" weight="regular" /> },
  ];

  const paperOptions: Array<SegmentOption<PaperMode>> = [
    { value: "normal", label: "Plain" },
    { value: "graph", label: "Grid" },
    { value: "dots", label: "Dots" },
  ];

  const widthOptions: Array<SegmentOption<EditorWidth>> = [
    { value: "normal", label: "Normal", icon: <ArrowsInLineHorizontalIcon className="size-4" weight="regular" /> },
    { value: "wide", label: "Wide", icon: <ArrowsOutLineHorizontalIcon className="size-4" weight="regular" /> },
  ];

  const editorOptions: Array<SegmentOption<EditorMode>> = [
    { value: "single", label: "Single" },
    { value: "multi", label: "Multi" },
  ];

  const taskFlushOptions: Array<SegmentOption<TaskAutoFlushMode>> = [
    { value: "off", label: "Off" },
    { value: "instant", label: "On" },
  ];

  const focusModeOptions: Array<SegmentOption<FocusMode>> = [
    { value: "off", label: "Off" },
    { value: "on", label: "On" },
  ];

  const openTaskSnapshotModal = (tabIndex: number) => {
    if (!onOpenHistoryModal) return;
    setMenuOpen(false);
    onOpenHistoryModal(tabIndex);
  };

  // Must stay synchronous: opening the floating window needs the click's user activation
  const toggleFloat = () => {
    setMenuOpen(false);
    onToggleFloat?.();
  };

  const restoreEditorFocusAfterControl = () => {
    if (isTouchInteraction()) return;
    onRestoreEditorFocus?.("menu-control-change");
  };

  const cycleFont = () => {
    setFontFamily(nextFontFamily(fontFamily));
    restoreEditorFocusAfterControl();
  };

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDownOutside = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".sp-companion-btn")) return;
      if (target?.closest('dialog[open], [role="dialog"]')) return;
      if (menuRef.current && !menuRef.current.contains(target)) {
        setMenuOpen(false);
        setShowInstallHelp(false);
      }
    };

    document.addEventListener("pointerdown", handlePointerDownOutside);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDownOutside);
    };
  }, [menuOpen]);

  return (
    <div className="relative" ref={menuRef}>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        className="sp-footer-btn"
        onMouseDown={preserveEditorFocusOnMouseDown}
        onClick={() => {
          haptic("light");
          const opening = !menuOpen;
          show("");
          setShowInstallHelp(false);
          if (isTouchInteraction()) {
            // Dismiss software keyboard once if open, and never summon it when toggling System.
            onBlurEditor?.();
            setFocusIntent("navigating");
          }
          setMenuOpen(opening);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setMenuOpen(true);
            navigate("", true);
          }
        }}
      >
        System
      </button>
      {menuOpen && (
        <section
          ref={panel}
          className={panelClassName}
          aria-label="System controls"
          style={{
            maxHeight: "calc(var(--sp-app-height, 100dvh) - 72px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px))",
            overflowY: "auto",
          }}
          onKeyDown={(e) => {
            if (
              e.target instanceof HTMLInputElement ||
              e.target instanceof HTMLTextAreaElement ||
              e.target instanceof HTMLSelectElement
            ) {
              return;
            }
            const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
            const index = buttons.indexOf(e.target as HTMLButtonElement);
            if (e.key === "ArrowRight" && (e.target as HTMLElement).closest("[data-forward]")) {
              e.preventDefault();
              buttons[index]?.click();
              return;
            }
            if (["Home", "End", "ArrowUp", "ArrowDown"].includes(e.key)) {
              e.preventDefault();
              buttons[
                e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? buttons.length - 1
                    : (index + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length
              ]?.focus();
            }
          }}
        >
          <div key={section} className="system-view">
            {section ? (
              <>
                <button
                  type="button"
                  className="system-back"
                  aria-label="Back to System"
                  onMouseDown={preserveEditorFocusOnMouseDown}
                  onClick={() => {
                    haptic("light");
                    navigate("", !isTouchInteraction());
                  }}
                >
                  <CaretLeftIcon size={15} />
                  <span>{section}</span>
                </button>
                <div className={dividerClassName} />
              </>
            ) : (
              <>
                {onPage &&
                  (
                    [
                      ["dashboard", "calendar", "goals", "fitness"],
                      ["new", "browse", "today"],
                    ] as const
                  ).map((group) => (
                    <div key={group[0]}>
                      {group.map((key) => {
                        const Icon = {
                          dashboard: ChartBarIcon,
                          calendar: CalendarBlankIcon,
                          goals: TargetIcon,
                          fitness: BarbellIcon,
                          new: PlusIcon,
                          browse: FilesIcon,
                          today: CalendarCheckIcon,
                        }[key];
                        return (
                          <ActionMenuRow
                            key={key}
                            label={key === "goals" ? "Goals" : pageCommands[key]}
                            onClick={() => {
                              setMenuOpen(false);
                              if (isTouchInteraction()) onBlurEditor?.();
                              onPage(key);
                            }}
                          >
                            <Icon size={16} className="shrink-0 text-[var(--sp-text-secondary)]" />
                          </ActionMenuRow>
                        );
                      })}
                      {group[0] === "dashboard" && onOpenFocus && (
                        <FocusMenuRow
                          menuOpen={menuOpen}
                          onClick={() => {
                            setMenuOpen(false);
                            if (isTouchInteraction()) onBlurEditor?.();
                            onOpenFocus();
                          }}
                          onStopAmbience={() => {
                            getAmbienceController().stop();
                            setMenuOpen(false);
                          }}
                        />
                      )}
                      <div className={dividerClassName} />
                    </div>
                  ))}
                {sections.map((name) => (
                  <div key={name} data-forward={name}>
                    <ActionMenuRow
                      label={name}
                      onClick={() => {
                        haptic("light");
                        navigate(name, !isTouchInteraction());
                      }}
                    >
                      <CaretRightIcon
                        size={14}
                        className="shrink-0 text-[var(--sp-text-muted)] transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--sp-text-secondary)]"
                      />
                    </ActionMenuRow>
                  </div>
                ))}
                {(canInstallApp || onToggleFloat) && <div className={dividerClassName} />}
                {canInstallApp && onInstallApp ? (
                  <ActionMenuRow
                    label="Install app"
                    onClick={() => {
                      if (installInstructions) {
                        setShowInstallHelp((prev) => !prev);
                      } else {
                        setMenuOpen(false);
                        onInstallApp();
                      }
                    }}
                  >
                    <DownloadSimpleIcon size={16} className="shrink-0 text-[var(--sp-text-secondary)]" />
                  </ActionMenuRow>
                ) : null}
                {showInstallHelp && installInstructions ? (
                  <p className="mx-2 my-1.5 rounded-[var(--sp-radius-sm)] bg-[var(--sp-hover)] px-2.5 py-2 text-[12px] leading-relaxed text-[var(--sp-text-secondary)]">
                    {installInstructions}
                  </p>
                ) : null}
                {onToggleFloat ? (
                  <ActionMenuRow
                    label={isFloating ? "Floating" : "Float"}
                    pressed={isFloating}
                    onClick={toggleFloat}
                    icon={<PictureInPictureIcon className="size-4" weight={isFloating ? "fill" : "regular"} />}
                  />
                ) : null}
                <Link
                  to="/landing"
                  className={actionRowClassName}
                  onClick={() => {
                    haptic("light");
                    setMenuOpen(false);
                  }}
                >
                  <MenuRowContent label="About">
                    <InfoIcon size={16} className="shrink-0 text-[var(--sp-text-secondary)]" />
                  </MenuRowContent>
                </Link>
              </>
            )}
            {section === sections[0] && (
              <>
                {onPage && (
                  <ActionMenuRow
                    label={pageCommands.unfinished}
                    onClick={() => {
                      setMenuOpen(false);
                      onPage("unfinished");
                    }}
                  >
                    <CaretRightIcon size={14} className="shrink-0 text-[var(--sp-text-muted)]" />
                  </ActionMenuRow>
                )}
                <DocumentStatsRows />
                <ActionMenuRow
                  label="Closed today"
                  onClick={() => openTaskSnapshotModal(0)}
                  icon={
                    <CheckCircleIcon
                      className={cx("size-4", todayCompletedTasks > 0 && "text-[var(--sp-accent)]")}
                      weight="regular"
                    />
                  }
                >
                  <ValueLabel>{Math.max(todayCompletedTasks, 0)}</ValueLabel>
                </ActionMenuRow>
                <ActionMenuRow label="Snapshots" onClick={() => openTaskSnapshotModal(1)}>
                  <ValueLabel>{Math.max(snapshotCount, 0)}</ValueLabel>
                </ActionMenuRow>
              </>
            )}
            {section === sections[1] && (
              <>
                <StaticMenuRow label="Theme">
                  <SegmentedControl
                    ariaLabel="Theme"
                    value={theme}
                    options={themeOptions}
                    onChange={(next) => {
                      setTheme(next);
                      restoreEditorFocusAfterControl();
                    }}
                  />
                </StaticMenuRow>
                <StaticMenuRow label="Paper">
                  <SegmentedControl
                    ariaLabel="Paper"
                    value={paperMode}
                    options={paperOptions}
                    onChange={(next) => {
                      setPaperMode(next);
                      restoreEditorFocusAfterControl();
                    }}
                    variant="text"
                  />
                </StaticMenuRow>
                <StaticMenuRow label="Width">
                  <SegmentedControl
                    ariaLabel="Editor width"
                    value={editorWidth}
                    options={widthOptions}
                    onChange={(next) => {
                      next === "normal" ? setNormalWidth() : setWideWidth();
                      restoreEditorFocusAfterControl();
                    }}
                  />
                </StaticMenuRow>
                <ActionMenuRow
                  label="Font"
                  onClick={cycleFont}
                  icon={<TextAaIcon className="size-4" weight="regular" />}
                >
                  <ValueLabel>{currentFontDisplayValue}</ValueLabel>
                </ActionMenuRow>
                <StaticMenuRow label="Text size">
                  <SegmentedControl<TextSize>
                    ariaLabel="Text size"
                    value={textSize}
                    options={TEXT_SIZE_OPTIONS}
                    onChange={(next) => {
                      setTextSize(next);
                      restoreEditorFocusAfterControl();
                    }}
                    variant="text"
                  />
                </StaticMenuRow>
                <StaticMenuRow label="Cursor">
                  <CursorColorControl
                    value={cursorColor}
                    isDarkMode={isDarkMode}
                    onChange={(next) => {
                      setCursorColor(next);
                      restoreEditorFocusAfterControl();
                    }}
                  />
                </StaticMenuRow>
                <StaticMenuRow label="Caret">
                  <SegmentedControl<CursorMotion>
                    ariaLabel="Cursor motion"
                    value={cursorMotion}
                    options={CURSOR_MOTION_OPTIONS.map((o) => ({
                      value: o.value,
                      label: o.label,
                      content: o.label,
                    }))}
                    onChange={(next) => {
                      setCursorMotion(next);
                      restoreEditorFocusAfterControl();
                    }}
                    variant="text"
                  />
                </StaticMenuRow>
                <CursorMotionPreview
                  motion={cursorMotion}
                  color={isDarkMode ? CURSOR_COLORS[cursorColor].valueDark : CURSOR_COLORS[cursorColor].valueLight}
                />
                {cursorMotionControl}
              </>
            )}
            {section === sections[2] && (
              <>
                <StaticMenuRow label="Focus">
                  <SegmentedControl
                    ariaLabel="Focus mode"
                    value={focusMode}
                    options={focusModeOptions}
                    onChange={(next) => {
                      setFocusMode(next);
                      restoreEditorFocusAfterControl();
                    }}
                    variant="text"
                  />
                </StaticMenuRow>
                <StaticMenuRow label="Editor">
                  <SegmentedControl
                    ariaLabel="Editor mode"
                    value={editorMode}
                    options={editorOptions}
                    onChange={(next) => {
                      if (next === editorMode) return;
                      next === "single" ? setSingleMode() : setMultiMode();
                      restoreEditorFocusAfterControl();
                    }}
                    variant="text"
                  />
                </StaticMenuRow>
                <div className={dividerClassName} />
                <StaticMenuRow label="Task flush">
                  <SegmentedControl
                    ariaLabel="Task flush"
                    value={taskAutoFlushMode}
                    options={taskFlushOptions}
                    onChange={(next) => {
                      setTaskAutoFlushMode(next);
                      restoreEditorFocusAfterControl();
                    }}
                    variant="text"
                  />
                </StaticMenuRow>
              </>
            )}
            {section === sections[3] && <Account onCloseMenu={() => setMenuOpen(false)} />}
          </div>
        </section>
      )}
    </div>
  );
};
