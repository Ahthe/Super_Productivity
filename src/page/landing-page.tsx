import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CalendarBlankIcon,
  CloudCheckIcon,
  CommandIcon,
  MicrophoneIcon,
  NotebookIcon,
  TargetIcon,
} from "@phosphor-icons/react";
import { Link } from "react-router-dom";

const PILLARS = [
  {
    icon: NotebookIcon,
    title: "Quiet Markdown paper",
    body: "Daily and named pages that open instantly, stay local-first, and turn checkboxes, times, and hashtags into structured action.",
  },
  {
    icon: CalendarBlankIcon,
    title: "Time blocks & calendar",
    body: "Write @6am - @7am inline or drag blocks directly across day, week, and month views — synced cleanly with Google Calendar.",
  },
  {
    icon: TargetIcon,
    title: "Goals, streaks & focus",
    body: "Track weekly and monthly targets with #shortcuts, live streak heatmaps, Pomodoro & Deep Work timers, and ambient soundscapes.",
  },
  {
    icon: MicrophoneIcon,
    title: "Mew voice coach",
    body: "Real-time voice and text accountability coach with persistent memory folders, daily reviews, and 1-tap undoable workspace actions.",
  },
] as const;

const SHORTCUTS = [
  { keys: "⌘ / Ctrl + K", desc: "Jump to any page or run a command" },
  { keys: "/", desc: "Insert inline calendar, dashboard, heatmap, or focus timer" },
  { keys: "- [ ]", desc: "Create an interactive checkbox task" },
  { keys: "@6am - @7am", desc: "Place a task directly onto your calendar timeline" },
  { keys: "#goal", desc: "Link tasks and time blocks to a category or goal" },
] as const;

export const LandingPage = () => {
  return (
    <div className="bg-dots-paper flex min-h-dvh flex-col bg-[var(--sp-paper)] px-5 py-10 text-[var(--sp-text)] antialiased sm:px-8 sm:py-14">
      <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col">
        <header className="flex items-center justify-between gap-4">
          <Link
            to="/"
            className="inline-flex min-h-10 items-center gap-2 rounded-[10px] border border-[var(--sp-border)] bg-[var(--sp-elevated)] px-3.5 text-sm font-medium text-[var(--sp-text)] shadow-[var(--sp-shadow-subtle)] transition-[background-color,border-color,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:border-[var(--sp-border-strong)] hover:bg-[var(--sp-hover)] active:scale-[0.96]"
          >
            <ArrowLeftIcon size={15} weight="bold" aria-hidden="true" />
            <span>Back to paper</span>
          </Link>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--sp-border)] bg-[var(--sp-surface)] px-3 py-1 text-xs font-medium text-[var(--sp-text-secondary)]">
            <CloudCheckIcon size={14} className="text-[var(--sp-accent)]" aria-hidden="true" />
            Local-first · Optional cloud sync
          </span>
        </header>

        <main className="my-auto py-12 sm:py-16">
          <section className="space-y-5">
            <p className="text-xs font-semibold tracking-[0.08em] text-[var(--sp-accent)] uppercase">
              Super Productivity
            </p>
            <h1 className="text-3xl font-semibold tracking-[-0.035em] text-[var(--sp-text)] sm:text-[40px] sm:leading-[1.12]">
              One calm page to plan, focus, and finish what matters today.
            </h1>
            <p className="max-w-xl text-[15.5px] leading-relaxed text-[var(--sp-text-secondary)]">
              Most productivity tools drown you in menus and configuration. Super Productivity starts with a single
              quiet Markdown sheet — with your calendar, goals, focus timer, and Mew accountability coach one keystroke
              away.
            </p>
            <div className="flex flex-wrap items-center gap-3 pt-2">
              <Link
                to="/"
                className="group inline-flex min-h-11 items-center gap-2 rounded-[11px] bg-[var(--sp-primary-button)] px-5 text-sm font-semibold text-[var(--sp-primary-button-text)] shadow-[var(--sp-shadow-btn-primary)] transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:-translate-y-0.5 hover:bg-[var(--sp-primary-button-hover)] active:translate-y-0 active:scale-[0.965]"
              >
                <span>Open paper</span>
                <ArrowRightIcon
                  size={15}
                  weight="bold"
                  aria-hidden="true"
                  className="transition-transform duration-150 group-hover:translate-x-0.5"
                />
              </Link>
              <a
                href="https://github.com/Ahthe/Super_Productivity"
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex min-h-11 items-center gap-2 rounded-[11px] border border-[var(--sp-border-strong)] bg-[var(--sp-elevated)] px-4 text-sm font-medium text-[var(--sp-text)] shadow-[var(--sp-shadow-subtle)] transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:bg-[var(--sp-hover)] active:scale-[0.97]"
              >
                View on GitHub
              </a>
            </div>
          </section>

          <section className="mt-12 grid gap-3 sm:grid-cols-2" aria-label="Core capabilities">
            {PILLARS.map(({ icon: Icon, title, body }) => (
              <div
                key={title}
                className="rounded-[16px] border border-[var(--sp-border)] bg-[var(--sp-elevated)] p-5 shadow-[var(--sp-shadow-subtle)] transition-[border-color,box-shadow,transform] duration-150 hover:-translate-y-0.5 hover:border-[var(--sp-border-strong)] hover:shadow-[var(--sp-shadow-pill)]"
              >
                <div className="mb-3 inline-flex size-9 items-center justify-center rounded-[10px] bg-[var(--sp-accent-soft)] text-[var(--sp-accent)]">
                  <Icon size={18} weight="regular" aria-hidden="true" />
                </div>
                <h2 className="text-[15px] font-semibold tracking-[-0.015em] text-[var(--sp-text)]">{title}</h2>
                <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--sp-text-secondary)]">{body}</p>
              </div>
            ))}
          </section>

          <section
            className="mt-8 rounded-[16px] border border-[var(--sp-border)] bg-[var(--sp-elevated)] p-5 shadow-[var(--sp-shadow-subtle)]"
            aria-label="Quick syntax reference"
          >
            <div className="mb-3 flex items-center gap-2 text-xs font-semibold tracking-[0.06em] text-[var(--sp-text-muted)] uppercase">
              <CommandIcon size={14} aria-hidden="true" />
              <span>Quick syntax</span>
            </div>
            <div className="divide-y divide-[var(--sp-border)]">
              {SHORTCUTS.map((item) => (
                <div key={item.keys} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
                  <kbd className="rounded-[7px] border border-[var(--sp-border)] bg-[var(--sp-surface)] px-2 py-0.5 font-mono text-xs font-medium text-[var(--sp-text)] shadow-[var(--sp-shadow-subtle)]">
                    {item.keys}
                  </kbd>
                  <span className="text-[13px] text-[var(--sp-text-secondary)]">{item.desc}</span>
                </div>
              ))}
            </div>
          </section>
        </main>

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--sp-border)] pt-6 text-xs text-[var(--sp-text-secondary)]">
          <span>
            Open source · Built on{" "}
            <a
              href="https://github.com/unvalley/ephe"
              target="_blank"
              rel="noreferrer noopener"
              className="font-medium text-[var(--sp-accent)] hover:underline"
            >
              Ephe
            </a>
          </span>
          <a
            href="https://github.com/Ahthe/Super_Productivity/blob/main/docs/SUPABASE_SETUP.md"
            target="_blank"
            rel="noreferrer noopener"
            className="font-medium text-[var(--sp-accent)] hover:underline"
          >
            Self-host &amp; sync setup guide
          </a>
        </footer>
      </div>
    </div>
  );
};
