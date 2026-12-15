export const LandingPage = () => {
  return (
    <div className="bg-dots-paper flex min-h-dvh flex-col items-center justify-center bg-[var(--sp-paper)] px-4 py-20 text-[var(--sp-text)] antialiased">
      <div className="w-full max-w-lg space-y-12 sm:space-y-12">
        <div className="space-y-2 sm:space-y-2">
          <p className="">
            <samp>Super Productivity</samp> is :
          </p>
          <ol className="list-inside list-decimal space-y-1 text-[var(--sp-text-secondary)]">
            <li>A quiet markdown paper to organize your daily tasks, goals, and time blocks.</li>
            <li>
              <a
                href="https://github.com/Ahthe/Super_Productivity"
                target="_blank"
                className="text-[var(--sp-accent)] hover:underline"
                rel="noreferrer noopener"
              >
                OSS
              </a>
              , local-first, and free.
            </li>
          </ol>

          <p className="text-[var(--sp-text-secondary)]">
            No installs. No sign-up required. No noise.
            <br />
            You get one clean page to write what matters today.
          </p>
        </div>

        <div className="space-y-2 sm:space-y-2">
          <h2 className="font-normal text-[var(--sp-text)]">Why :</h2>
          <ul className="space-y-2 text-[var(--sp-text-secondary)]">
            <li>- Most note and todo apps are overloaded.</li>
            <li>- Just one quiet page is enough to plan, track, and finish your day.</li>
          </ul>
          <br />
          <p className="text-[var(--sp-text-secondary)]">
            Quickly capture todos, goals, and schedules. See the{" "}
            <a
              href="https://github.com/Ahthe/Super_Productivity/blob/main/docs/SUPABASE_SETUP.md"
              target="_blank"
              rel="noreferrer noopener"
              className="text-[var(--sp-accent)] hover:underline"
            >
              setup guide
            </a>{" "}
            for cross-device sync.
          </p>
        </div>

        <div className="my-10 flex justify-center">
          <a
            href="/"
            className="rounded-[var(--sp-radius-sm)] border border-[var(--sp-border-strong)] bg-[var(--sp-surface)] px-4 py-2 text-sm font-medium text-[var(--sp-text)] transition-colors hover:bg-[var(--sp-hover)]"
          >
            Open paper
          </a>
        </div>
      </div>

      <footer className="text-center text-sm text-[var(--sp-text-secondary)] sm:text-base">
        Built on{" "}
        <a href="https://github.com/unvalley/ephe" className="text-[var(--sp-accent)] hover:underline">
          Ephe
        </a>
        <p>
          Source Code on{" "}
          <a href="https://github.com/Ahthe/Super_Productivity" className="text-[var(--sp-accent)] hover:underline">
            GitHub
          </a>
        </p>
      </footer>
    </div>
  );
};
