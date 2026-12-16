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

const app = ReactDOM.createRoot(root);
loadWorkspace()
  .then(ensureSingletonHooks)
  .then(() =>
    app.render(
      <React.StrictMode>
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<EditorPage />} />
            <Route path="landing" element={<LandingPage />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
          <ToastContainer />
        </BrowserRouter>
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
      </main>,
    ),
  );
