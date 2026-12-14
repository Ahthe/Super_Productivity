export const LandingPage = () => {
  return (
    <div className="bg-dots-paper flex min-h-screen flex-col items-center justify-center px-4 py-20 antialiased">
      <div className="w-full max-w-lg space-y-12 sm:space-y-12">
        <div className="space-y-2 sm:space-y-2">
          <p className="">
            <samp>Super Productivity</samp> is :
          </p>
          <ol className="list-inside list-decimal">
            <li>A quiet markdown paper to organize your daily tasks, goals, and time blocks.</li>
            <li>
              <a
                href="https://github.com/Ahthe/Super_Productivity"
                target="_blank"
                className="text-blue-400 hover:underline"
                rel="noreferrer noopener"
              >
                OSS
              </a>
              , local-first, and free.
            </li>
          </ol>

          <p>
            No installs. No sign-up required. No noise.
            <br />
            You get one clean page to write what matters today.
          </p>
        </div>

        <div className="space-y-2 sm:space-y-2">
          <h2 className="font-normal">Why :</h2>
          <ul className="space-y-2">
            <li>- Most note and todo apps are overloaded.</li>
            <li>- Just one quiet page is enough to plan, track, and finish your day.</li>
          </ul>
          <br />
          <p>
            Quickly capture todos, goals, and schedules. See the{" "}
            <a
              href="https://github.com/Ahthe/Super_Productivity/blob/main/docs/SUPABASE_SETUP.md"
              target="_blank"
              rel="noreferrer noopener"
              className="text-blue-400 hover:underline"
            >
              setup guide
            </a>{" "}
            for cross-device sync.
          </p>
        </div>

        <div className="my-10 flex justify-center">
          <a
            href="/"
            className="dark:border-netural-600 rounded-md border border-neutral-400 px-3 py-1 text-neutral-400 transition-colors duration-300 hover:text-neutral-900 dark:text-neutral-400 dark:hover:border-neutral-100 dark:hover:text-neutral-100"
          >
            Open paper
          </a>
        </div>
      </div>

      <footer className="text-center text-sm text-neutral-600 sm:text-base dark:text-neutral-400">
        Built on{" "}
        <a href="https://github.com/unvalley/ephe" className="text-blue-400 hover:underline">
          Ephe
        </a>
        <p>
          Source Code on{" "}
          <a href="https://github.com/Ahthe/Super_Productivity" className="text-blue-400 hover:underline">
            GitHub
          </a>
        </p>
      </footer>
    </div>
  );
};
