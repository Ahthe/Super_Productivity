import { expect, type BrowserContext, type ConsoleMessage, type Page } from "@playwright/test";

export type RuntimeErrorRecord = {
  source: "pageerror" | "console.error" | "unhandledrejection";
  message: string;
  stack?: string;
};

export type RuntimeGuardOptions = {
  /** Optional allowlist predicates ONLY for intentionally induced network/auth failures in negative tests. */
  allow?: Array<(record: RuntimeErrorRecord) => boolean>;
};

const CRITICAL_PATTERNS = [
  /Maximum update depth exceeded/i,
  /update listener/i,
  /AggregateError/i,
  /Cannot read properties of/i,
  /Minified React error/i,
];

function isCriticalError(text: string): boolean {
  return CRITICAL_PATTERNS.some((re) => re.test(text));
}

export class RuntimeGuard {
  readonly errors: RuntimeErrorRecord[] = [];
  private readonly allow: Array<(record: RuntimeErrorRecord) => boolean>;

  constructor(options?: RuntimeGuardOptions) {
    this.allow = options?.allow ?? [];
  }

  private record(entry: RuntimeErrorRecord): void {
    const full = entry.stack ? `${entry.message}\n${entry.stack}` : entry.message;
    // Never allow critical React/CodeMirror runtime errors to be filtered out
    if (!isCriticalError(full) && this.allow.some((fn) => fn(entry))) {
      return;
    }
    this.errors.push(entry);
  }

  attachPage(page: Page): void {
    page.on("pageerror", (error) => {
      this.record({
        source: "pageerror",
        message: error.message || String(error),
        stack: error.stack,
      });
    });

    page.on("console", (msg: ConsoleMessage) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      const entry: RuntimeErrorRecord = {
        source: "console.error",
        message: text,
      };
      this.record(entry);
      // Best-effort extraction of inner AggregateError causes (e.g. Jotai flushCallbacks)
      void Promise.all(
        msg.args().map((arg) =>
          arg
            .evaluate((val) => {
              if (val && typeof val === "object" && "errors" in val && Array.isArray((val as AggregateError).errors)) {
                return (val as AggregateError).errors
                  .map((e) => (e instanceof Error ? `${e.name}: ${e.message}\n${e.stack ?? ""}` : String(e)))
                  .join("\n---\n");
              }
              return null;
            })
            .catch(() => null),
        ),
      ).then((details) => {
        const inner = details.filter(Boolean).join("\n");
        if (inner) entry.stack = inner;
      });
    });

    void page.addInitScript(() => {
      window.addEventListener("unhandledrejection", (event) => {
        const reason = event.reason;
        const msg = reason instanceof Error ? `${reason.message}\n${reason.stack ?? ""}` : String(reason);
        console.error(`[sp-unhandledrejection] ${msg}`);
      });
    });
  }

  attachContext(context: BrowserContext): void {
    for (const page of context.pages()) {
      this.attachPage(page);
    }
    context.on("page", (page) => this.attachPage(page));
  }

  assertClean(label = "browser runtime"): void {
    if (this.errors.length === 0) return;
    const summary = this.errors
      .map((e, i) => `${i + 1}. [${e.source}] ${e.message}${e.stack ? `\n${e.stack}` : ""}`)
      .join("\n\n");
    expect(this.errors, `Unexpected runtime errors during ${label}:\n\n${summary}`).toEqual([]);
  }
}

export function monitorPage(page: Page, options?: RuntimeGuardOptions): RuntimeGuard {
  const guard = new RuntimeGuard(options);
  guard.attachPage(page);
  return guard;
}
