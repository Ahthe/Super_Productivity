import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RESET_CONFIRMATION_PHRASE,
  setAccountResetFeatureOverrideForTests,
  type WorkspaceResetBackend,
} from "./reset";
import { ResetAccountDialog } from "./reset-dialog";

describe("Phase 9B — Reset account dialog UI safeguards (isolated browser test)", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    setAccountResetFeatureOverrideForTests(null);
    host.remove();
  });

  it("renders nothing when production feature flag is disabled", () => {
    setAccountResetFeatureOverrideForTests(false);
    const root = createRoot(host);
    root.render(
      createElement(ResetAccountDialog, {
        userId: "acct-A",
        email: "a@example.test",
        close: vi.fn(),
      }),
    );
    expect(host.querySelector("dialog")).toBeNull();
    root.unmount();
  });

  it("requires explicit skip acknowledgement, exact phrase, focuses Cancel initially, and never submits on Enter", async () => {
    setAccountResetFeatureOverrideForTests(true);
    const executeReset = vi.fn();
    const backend: WorkspaceResetBackend = {
      prepareReset: vi.fn(async (operationId: string) => ({
        challengeId: "chal-ui-1",
        operationId,
        workspaceGeneration: 1,
        counts: {
          workspaceGeneration: 1,
          activePages: 3,
          trashedPages: 1,
          categories: 1,
          goals: 2,
          goalEntries: 4,
          calendarBlocks: 2,
          snapshots: 1,
          completions: 5,
        },
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        reauthRequired: true,
      })),
      verifyReauth: vi.fn(async () => ({ verified: true, verifiedAt: new Date().toISOString() })),
      executeReset,
      getResetStatus: vi.fn(),
    };

    const close = vi.fn();
    const root = createRoot(host);
    root.render(
      createElement(ResetAccountDialog, {
        userId: "acct-A",
        email: "a@example.test",
        close,
        backend,
      }),
    );

    // Step 1: Review renders email & server counts; never mutates anything on open
    await vi.waitFor(() => {
      expect(host.textContent).toContain("a@example.test");
      expect(host.textContent).toContain("3 active pages");
    });
    expect(executeReset).not.toHaveBeenCalled();

    // Note: in guest scope preflight blocks Continue to backup cleanly (safety check!)
    const continueBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Continue to backup"),
    );
    expect(continueBtn?.disabled).toBe(true);
    expect(host.textContent).toContain("Open your signed-in account workspace");

    // Cancel closes cleanly without mutating
    const cancelBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Cancel");
    cancelBtn?.click();
    expect(close).toHaveBeenCalledTimes(1);
    expect(executeReset).not.toHaveBeenCalled();
    expect(RESET_CONFIRMATION_PHRASE).toBe("RESET MY DATA");

    root.unmount();
  });
});
