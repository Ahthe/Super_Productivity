import "./utils/theme-initializer";
import "./globals.css";
import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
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

class WorkspaceBoundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="mx-auto max-w-lg p-8">
        <h1>Unable to display your pages</h1>
        <p>Retry without clearing this device’s saved notes.</p>
        <a className="mt-4 inline-block underline" href="/repair.html">Check for an update</a>
      </main>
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
      <main className="mx-auto max-w-lg p-8">
        <h1>{connected ? "Google Calendar connected" : "Calendar connection did not finish"}</h1>
        {!connected && <p>Return to Account &amp; sync to try again.</p>}
        <a className="mt-4 inline-block underline" href="/">Return to your pages</a>
      </main>,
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
      <main className="mx-auto max-w-lg p-8">
        <h1>Unable to open local pages</h1>
        <p>Your existing papers have been left in place. Check browser storage and try again.</p>
        {scope !== guest && (
          <button type="button" onClick={() => switchWorkspace(guest)}>
            Return to original workspace
          </button>
        )}
        <button type="button" className="mt-4 underline" onClick={() => location.reload()}>
          Retry
        </button>
        <a className="ml-4 underline" href="/repair.html">Check for an update</a>
      </main>,
    ),
  );
}
void start();
