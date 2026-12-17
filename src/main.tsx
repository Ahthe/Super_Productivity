import "./utils/theme-initializer";
import "./globals.css";
import { ArrowLeft, RefreshCw, RotateCcw } from "lucide-react";
import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { BootScreen } from "./components/ui/boot-screen";
import { Button } from "./components/ui/button";
import { ensureSingletonHooks } from "./features/focus/deepwork";
import { guest, scope, switchWorkspace } from "./features/sync/scope";
import { NotFound } from "./page/404-page";
import { EditorPage } from "./page/editor-page";
import { LandingPage } from "./page/landing-page";
import { loadWorkspace } from "./utils/atoms/multi-document";
import { ToastContainer } from "./utils/components/toast";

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
      <BootScreen
        badge="Recovery"
        title="Unable to display your pages"
        description="Retry safely without clearing this device’s saved notes."
        actions={
          <>
            <Button type="button" onClick={() => location.reload()}>
              <RotateCcw className="size-3.5" />
              Retry
            </Button>
            <Button variant="outline" asChild>
              <a href="/repair.html" className="no-underline">
                <RefreshCw className="size-3.5" />
                Check for an update
              </a>
            </Button>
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
        badge="Google Calendar"
        title={connected ? "Google Calendar connected" : "Calendar connection did not finish"}
        description={connected ? "Your schedule is ready to sync." : "Return to Account & sync to try again."}
        actions={
          <Button asChild>
            <a href="/" className="no-underline">
              <ArrowLeft className="size-3.5" />
              Return to your pages
            </a>
          </Button>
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
          badge="Local storage"
          title="Unable to open local pages"
          description="Your existing papers are safe on this device. Check browser storage and try again."
          actions={
            <>
              <Button type="button" onClick={() => location.reload()}>
                <RotateCcw className="size-3.5" />
                Retry
              </Button>
              {scope !== guest && (
                <Button type="button" variant="outline" onClick={() => switchWorkspace(guest)}>
                  Return to original workspace
                </Button>
              )}
              <Button variant="outline" asChild>
                <a href="/repair.html" className="no-underline">
                  <RefreshCw className="size-3.5" />
                  Check for an update
                </a>
              </Button>
            </>
          }
        />,
      ),
    );
}
void start();
