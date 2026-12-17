import "./utils/theme-initializer";
import "./globals.css";
import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { BootScreen } from "./components/ui/boot-screen";
import { NotFound } from "./page/404-page";
import { EditorPage } from "./page/editor-page";
import { LandingPage } from "./page/landing-page";
import { ToastContainer } from "./utils/components/toast";
import { scope, guest, switchWorkspace } from "./features/sync/scope";
import { ensureSingletonHooks } from "./features/focus/deepwork";
import { loadWorkspace } from "./utils/atoms/multi-document";

const root = document.getElementById("root");
if (!root) {
  throw new Error("Root element not found");
}

const primaryBtnClass =
  "inline-flex min-h-[38px] cursor-pointer items-center justify-center rounded-[10px] bg-[var(--sp-primary-button)] px-4 text-[13.5px] font-medium text-[var(--sp-primary-button-text)] transition-opacity hover:opacity-90";
const outlineBtnClass =
  "inline-flex min-h-[38px] cursor-pointer items-center justify-center rounded-[10px] border border-[var(--sp-border)] bg-transparent px-4 text-[13.5px] font-medium text-[var(--sp-text)] no-underline transition-colors hover:bg-[var(--sp-hover)]";

class WorkspaceBoundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <BootScreen
        title="Unable to display your pages"
        description="Retry safely without clearing this device’s saved notes."
        actions={
          <>
            <button type="button" className={primaryBtnClass} onClick={() => location.reload()}>
              Retry
            </button>
            <a className={outlineBtnClass} href="/repair.html">
              Check for an update
            </a>
          </>
        }
      />
    );
  }
}

const app = ReactDOM.createRoot(root);
async function start() {
  if (location.pathname === "/auth/google-calendar/callback") {
    const query = new URLSearchParams(location.search);
    const code = query.get("code");
    const state = query.get("state");
    history.replaceState(null, "", "/");
    let connected = false;
    if (code && state && import.meta.env.VITE_ENABLE_GOOGLE_CALENDAR === "true") {
      try {
        const { getSupabaseClient } = await import("./features/sync/supabase");
        const client = getSupabaseClient();
        if (client && (await client.auth.getSession()).data.session) {
          const { data, error } = await client.functions.invoke("google-calendar-oauth", {
            body: { action: "callback", code, state },
          });
          connected = !error && data?.status === "connected";
        }
      } catch {
        // Never include OAuth codes or provider errors in logs or the UI.
      }
    }
    app.render(
      <BootScreen
        title={connected ? "Google Calendar connected" : "Calendar connection did not finish"}
        description={connected ? "Your schedule is ready to sync." : "Return to Account & sync to try again."}
        actions={
          <a className={primaryBtnClass + " no-underline"} href="/">
            Return to your pages
          </a>
        }
      />,
    );
    return;
  }
  return loadWorkspace()
    .then(ensureSingletonHooks)
    .then(() =>
      app.render(
        <React.StrictMode>
          <WorkspaceBoundary>
            <BrowserRouter>
              <Routes>
                <Route path="/" element={<EditorPage />} />
                <Route path="landing" element={<LandingPage />} />
                <Route path="*" element={<NotFound />} />
              </Routes>
              <ToastContainer />
            </BrowserRouter>
          </WorkspaceBoundary>
        </React.StrictMode>,
      ),
    )
    .catch(() =>
      app.render(
        <BootScreen
          title="Unable to open local pages"
          description="Your existing papers are safe on this device. Check browser storage and try again."
          actions={
            <>
              <button type="button" className={primaryBtnClass} onClick={() => location.reload()}>
                Retry
              </button>
              {scope !== guest && (
                <button type="button" className={outlineBtnClass} onClick={() => switchWorkspace(guest)}>
                  Return to original workspace
                </button>
              )}
              <a className={outlineBtnClass} href="/repair.html">
                Check for an update
              </a>
            </>
          }
        />,
      ),
    );
}
void start();
