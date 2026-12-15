import { EyeIcon, EyeSlashIcon, XIcon } from "@phosphor-icons/react";
import { useAtomValue } from "jotai";
import { useEffect, useId, useRef, useState } from "react";
import { saveStatusAtom } from "../../utils/atoms/multi-document";
import { setFocusIntent } from "../../utils/focus-policy";
import {
  authStateAtom,
  clearAuthNotice,
  MIN_PASSWORD_LENGTH,
  requestPasswordReset,
  resendConfirmationEmail,
  signInWithEmail,
  signInWithGoogle,
  signUpWithEmail,
} from "./auth";
import {
  importWorkspaceToAccount,
  inspectWorkspaceSummary,
  openCloudWorkspaceForAccount,
  type WorkspacePreviewSummary,
} from "./migration";
import { accountIdFromScope, getAccountWorkspaceMeta, guest, scope } from "./scope";
import "./sync.css";

export type AuthDialogMode = "signin" | "signup" | "reset" | "verify";

export type OpenAuthDialogDetail = {
  mode?: AuthDialogMode;
  heading?: string;
};

export function openAuthDialog(detail?: OpenAuthDialogDetail): void {
  window.dispatchEvent(new CustomEvent<OpenAuthDialogDetail>("sp-open-auth", { detail }));
}

function count(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

export function AuthDialog({
  initialMode = "signin",
  initialHeading,
  close,
}: {
  initialMode?: AuthDialogMode;
  initialHeading?: string;
  close: () => void;
}) {
  const auth = useAtomValue(authStateAtom);
  const saved = useAtomValue(saveStatusAtom);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const confirmInputRef = useRef<HTMLInputElement>(null);
  const inFlightRef = useRef(false);
  const titleId = useId();
  const errorId = useId();

  const [mode, setMode] = useState<AuthDialogMode>(initialMode);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [resendCooldown, setResendCooldown] = useState(0);

  const [migrationPreview, setMigrationPreview] = useState<WorkspacePreviewSummary | null>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);

  const scopeAccountId = accountIdFromScope(scope);
  const inOwnAccountWorkspace = Boolean(auth.user && scopeAccountId === auth.user.id);
  const existingMeta = auth.user ? getAccountWorkspaceMeta(auth.user.id) : null;
  const needsWorkspaceChoice =
    auth.status === "signed_in" &&
    Boolean(auth.user) &&
    !inOwnAccountWorkspace &&
    (!existingMeta || existingMeta.mode === "local");

  // Returning user with a remembered cloud/imported workspace enters directly without a modal
  useEffect(() => {
    if (
      auth.status === "signed_in" &&
      auth.user &&
      !inOwnAccountWorkspace &&
      existingMeta &&
      (existingMeta.mode === "cloud" || existingMeta.mode === "imported")
    ) {
      openCloudWorkspaceForAccount({ userId: auth.user.id, email: auth.user.email });
    }
  }, [auth.status, auth.user, inOwnAccountWorkspace, existingMeta]);

  useEffect(() => {
    setFocusIntent("form");
    const node = dialogRef.current;
    node?.showModal();
    return () => {
      node?.close();
      setFocusIntent("returning");
    };
  }, []);

  useEffect(() => {
    if (auth.notice) {
      setError(auth.notice);
      clearAuthNotice();
    }
  }, [auth.notice]);

  // Close automatically once re-authenticated in an existing account workspace
  useEffect(() => {
    if (auth.status === "signed_in" && auth.user && !needsWorkspaceChoice) {
      close();
    }
  }, [auth.status, auth.user, needsWorkspaceChoice, close]);

  // Inspect guest workspace; if it is empty, open the account's cloud workspace automatically
  // with zero unnecessary decision screen (6.6D Guest Workspace Rules).
  useEffect(() => {
    if (!needsWorkspaceChoice || !auth.user) return;
    let active = true;
    const signedInUser = auth.user;
    void inspectWorkspaceSummary(guest)
      .then((summary) => {
        if (!active) return;
        if (!summary.hasMeaningfulData) {
          openCloudWorkspaceForAccount({ userId: signedInUser.id, email: signedInUser.email });
          return;
        }
        setMigrationPreview(summary);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [needsWorkspaceChoice, auth.user]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldown]);

  const switchMode = (next: AuthDialogMode) => {
    setMode(next);
    setError("");
    setMessage("");
    setShowPassword(false);
    setShowConfirm(false);
    if (next === "signin") setConfirmPassword("");
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (inFlightRef.current || busy) return;

    setError("");
    setMessage("");

    const trimmedEmail = email.trim();
    if (!trimmedEmail?.includes("@")) {
      setError("Enter a valid email address.");
      emailInputRef.current?.focus();
      return;
    }

    if (mode === "reset") {
      inFlightRef.current = true;
      setBusy(true);
      try {
        const res = await requestPasswordReset(trimmedEmail);
        if (res.error) setError(res.error);
        else setMessage(`We sent a password reset link to ${trimmedEmail}.`);
      } finally {
        inFlightRef.current = false;
        setBusy(false);
      }
      return;
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      passwordInputRef.current?.focus();
      return;
    }

    if (mode === "signup" && password !== confirmPassword) {
      setError("Passwords do not match. Re-enter both fields to continue.");
      confirmInputRef.current?.focus();
      return;
    }

    inFlightRef.current = true;
    setBusy(true);
    try {
      if (mode === "signin") {
        const res = await signInWithEmail(trimmedEmail, password);
        if (res.error) {
          setError(res.error);
        } else {
          setPassword("");
          setConfirmPassword("");
        }
      } else if (mode === "signup") {
        const res = await signUpWithEmail(trimmedEmail, password);
        if (res.error) {
          setError(res.error);
        } else if (res.needsConfirmation) {
          setPassword("");
          setConfirmPassword("");
          setResendCooldown(30);
          setMode("verify");
        } else {
          setPassword("");
          setConfirmPassword("");
        }
      }
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };

  const handleResend = async () => {
    if (resendCooldown > 0 || busy || !email.trim()) return;
    setError("");
    setMessage("");
    setBusy(true);
    try {
      const res = await resendConfirmationEmail(email.trim());
      if (res.error) setError(res.error);
      else {
        setMessage("Verification email sent again.");
        setResendCooldown(30);
      }
    } finally {
      setBusy(false);
    }
  };

  const headingText = needsWorkspaceChoice
    ? "Bring your notes into this account?"
    : mode === "verify"
      ? "Check your email"
      : mode === "reset"
        ? "Reset password"
        : mode === "signup"
          ? "Create account"
          : "Sign in";

  const locked = migrationBusy || saved !== "saved";

  return (
    <dialog
      ref={dialogRef}
      className="sp-dialog sp-auth-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onPointerDown={(e) => {
        if (e.target === dialogRef.current) close();
      }}
    >
      <header className="sp-auth-header">
        <h2 id={titleId}>{headingText}</h2>
        <button type="button" className="sp-icon-btn" aria-label="Close" onClick={close}>
          <XIcon size={18} />
        </button>
      </header>

      <div className="sp-auth-body">
        {needsWorkspaceChoice && auth.user ? (
          <div className="sp-auth-stack">
            <p className="sp-auth-subtitle">
              Your existing notes will be saved to <strong>{auth.user.email}</strong> and become available on your other
              devices.
            </p>
            <div className="sp-sync-notice">
              {migrationPreview ? (
                <p>
                  Found on this device:{" "}
                  {[
                    count(migrationPreview.pages, "active page"),
                    ...(migrationPreview.trashedPages > 0
                      ? [count(migrationPreview.trashedPages, "deleted page")]
                      : []),
                    count(migrationPreview.goals, "goal"),
                    count(migrationPreview.blocks, "block"),
                    ...(migrationPreview.snapshots > 0 ? [count(migrationPreview.snapshots, "snapshot")] : []),
                  ].join(" · ")}
                </p>
              ) : (
                <p>Checking notes on this device…</p>
              )}
              <p>Your local guest copy stays untouched either way.</p>
            </div>
            {error && (
              <p id={errorId} role="alert" className="sp-sync-error">
                {error}
              </p>
            )}
            <button
              type="button"
              className="sp-btn sp-btn-primary sp-sync-primary"
              disabled={locked || !migrationPreview}
              onClick={() => {
                if (!auth.user) return;
                setError("");
                setMigrationBusy(true);
                void importWorkspaceToAccount({
                  userId: auth.user.id,
                  email: auth.user.email,
                  sourceScope: guest,
                })
                  .then((res) => {
                    if (res.reason === "already_initialized") {
                      setMigrationBusy(false);
                      setError(
                        "This account already has saved notes. Choose Keep separate to open your cloud notes without overwriting them.",
                      );
                    }
                  })
                  .catch(() => {
                    setMigrationBusy(false);
                    setError("Could not import local notes.");
                  });
              }}
            >
              {migrationBusy ? "Bringing notes…" : "Bring my notes"}
            </button>
            <button
              type="button"
              className="sp-btn sp-btn-secondary"
              disabled={locked}
              onClick={() => {
                if (!auth.user) return;
                openCloudWorkspaceForAccount({ userId: auth.user.id, email: auth.user.email });
              }}
            >
              Keep separate
            </button>
          </div>
        ) : mode === "verify" ? (
          <div className="sp-auth-stack">
            <p className="sp-auth-subtitle">
              We sent a verification link to <strong>{email.trim()}</strong>. Open the link in your email to activate
              your account and start syncing.
            </p>
            {error && (
              <p id={errorId} role="alert" className="sp-sync-error">
                {error}
              </p>
            )}
            {message && (
              <p aria-live="polite" className="sp-sync-notice">
                {message}
              </p>
            )}
            <button
              type="button"
              className="sp-btn sp-btn-primary sp-sync-primary"
              disabled={busy || resendCooldown > 0}
              onClick={() => void handleResend()}
            >
              {busy
                ? "Sending…"
                : resendCooldown > 0
                  ? `Resend email (${resendCooldown}s)`
                  : "Resend verification email"}
            </button>
            <button
              type="button"
              className="sp-btn sp-btn-secondary"
              disabled={busy}
              onClick={() => {
                switchMode("signup");
                requestAnimationFrame(() => emailInputRef.current?.focus());
              }}
            >
              Use a different email
            </button>
            <button
              type="button"
              className="sp-btn sp-btn-ghost"
              disabled={busy}
              onClick={() => switchMode("signin")}
            >
              Return to sign in
            </button>
          </div>
        ) : (
          <form className="sp-auth-form" onSubmit={(e) => void handleSubmit(e)} noValidate>
            {initialHeading && <p className="sp-auth-subtitle">{initialHeading}</p>}

            {mode !== "reset" && (
              <fieldset className="sp-sync-tabs" aria-label="Account mode">
                <button
                  type="button"
                  aria-pressed={mode === "signin"}
                  onClick={() => switchMode("signin")}
                >
                  Sign in
                </button>
                <button
                  type="button"
                  aria-pressed={mode === "signup"}
                  onClick={() => switchMode("signup")}
                >
                  Create account
                </button>
              </fieldset>
            )}

            <div className="sp-auth-field">
              <label htmlFor={`${titleId}-email`}>Email</label>
              <input
                ref={emailInputRef}
                id={`${titleId}-email`}
                className="sp-sync-input"
                type="email"
                inputMode="email"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="email"
                enterKeyHint={mode === "reset" ? "send" : "next"}
                placeholder="you@example.com"
                required
                value={email}
                aria-invalid={error.toLowerCase().includes("email") || undefined}
                aria-describedby={error ? errorId : undefined}
                onChange={(e) => setEmail(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && mode !== "reset" && !password) {
                    e.preventDefault();
                    passwordInputRef.current?.focus();
                  }
                }}
              />
            </div>

            {mode !== "reset" && (
              <div className="sp-auth-field">
                <div className="sp-auth-label-row">
                  <label htmlFor={`${titleId}-password`}>Password</label>
                  {mode === "signin" && (
                    <button
                      type="button"
                      className="sp-auth-inline-link"
                      onClick={() => switchMode("reset")}
                    >
                      Forgot password?
                    </button>
                  )}
                </div>
                <div className="sp-password-wrap">
                  <input
                    ref={passwordInputRef}
                    id={`${titleId}-password`}
                    className="sp-sync-input sp-password-input"
                    type={showPassword ? "text" : "password"}
                    autoComplete={mode === "signup" ? "new-password" : "current-password"}
                    enterKeyHint={mode === "signup" ? "next" : "done"}
                    placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
                    required
                    minLength={MIN_PASSWORD_LENGTH}
                    value={password}
                    aria-invalid={error.toLowerCase().includes("password") || undefined}
                    aria-describedby={error ? errorId : undefined}
                    onChange={(e) => setPassword(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && mode === "signup" && !confirmPassword) {
                        e.preventDefault();
                        confirmInputRef.current?.focus();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="sp-password-toggle"
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    aria-pressed={showPassword}
                    onClick={() => setShowPassword((prev) => !prev)}
                  >
                    {showPassword ? <EyeSlashIcon size={18} /> : <EyeIcon size={18} />}
                  </button>
                </div>
              </div>
            )}

            {mode === "signup" && (
              <div className="sp-auth-field">
                <label htmlFor={`${titleId}-confirm`}>Confirm password</label>
                <div className="sp-password-wrap">
                  <input
                    ref={confirmInputRef}
                    id={`${titleId}-confirm`}
                    className="sp-sync-input sp-password-input"
                    type={showConfirm ? "text" : "password"}
                    autoComplete="new-password"
                    enterKeyHint="done"
                    placeholder="Re-enter your password"
                    required
                    minLength={MIN_PASSWORD_LENGTH}
                    value={confirmPassword}
                    aria-invalid={error.toLowerCase().includes("match") || undefined}
                    aria-describedby={error ? errorId : undefined}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                  />
                  <button
                    type="button"
                    className="sp-password-toggle"
                    aria-label={showConfirm ? "Hide confirm password" : "Show confirm password"}
                    aria-pressed={showConfirm}
                    onClick={() => setShowConfirm((prev) => !prev)}
                  >
                    {showConfirm ? <EyeSlashIcon size={18} /> : <EyeIcon size={18} />}
                  </button>
                </div>
              </div>
            )}

            {error && (
              <p id={errorId} role="alert" className="sp-sync-error">
                {error}
              </p>
            )}

            {message && (
              <p aria-live="polite" className="sp-sync-notice">
                {message}
              </p>
            )}

            <button
              type="submit"
              className="sp-btn sp-btn-primary sp-sync-primary"
              disabled={busy}
              aria-busy={busy}
            >
              {busy
                ? mode === "reset"
                  ? "Sending…"
                  : mode === "signup"
                    ? "Creating account…"
                    : "Signing in…"
                : mode === "reset"
                  ? "Send reset link"
                  : mode === "signup"
                    ? "Create account"
                    : "Sign in"}
            </button>

            {auth.googleEnabled && mode !== "reset" && (
              <button
                type="button"
                className="sp-btn sp-btn-secondary"
                disabled={busy}
                onClick={() => {
                  setError("");
                  void signInWithGoogle().then((res) => {
                    if (res.error) setError(res.error);
                  });
                }}
              >
                Continue with Google
              </button>
            )}

            {mode === "reset" && (
              <button
                type="button"
                className="sp-btn sp-btn-ghost"
                disabled={busy}
                onClick={() => switchMode("signin")}
              >
                Back to sign in
              </button>
            )}
          </form>
        )}
      </div>
    </dialog>
  );
}
