import { flushSync } from "react-dom";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpIcon, KeyboardIcon, XIcon, StopIcon } from "@phosphor-icons/react";
import ThinkingOrb from "../../components/ui/thinking-orbs";
import { usePrefersReducedMotion } from "../../utils/hooks/use-cursor-motion";
import { timeRange } from "../calendar/schedule";
import { isAccountScope, scope } from "../sync/scope";
import { recordClip } from "./flash-dictation";
import { MewAssistant } from "./mew-assistant";
import "./mew-pill.css";

interface Dictation {
  processLocally?: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onstart: () => void;
  onerror: (event: { error: string }) => void;
  onresult: (event: { results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }> }) => void;
  onend: () => void;
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Dictation;
  webkitSpeechRecognition?: new () => Dictation;
};

function prepareTask(text: string) {
  const plain = text.trim().replace(/^- \[ \]\s*/, "");
  const candidate = plain.replace(
    /\s+(?:from\s+)?(\d{1,2}(?::\d\d)?)\s*([ap])\.?m\.?\s*(?:to|until|[-–])\s*(\d{1,2}(?::\d\d)?)\s*([ap])\.?m\.?$/i,
    " @$1$2m - @$3$4m",
  );
  return timeRange(candidate) ? candidate : plain;
}

type Mode = "ready" | "starting" | "listening" | "thinking" | "review";

export function MewPill({
  destination,
  add,
  dismiss,
}: {
  destination: string;
  add: (text: string) => boolean;
  dismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const speech = useRef<Dictation | null>(null);
  const clip = useRef<ReturnType<typeof recordClip> | null>(null);
  const preferClip = useRef(false);
  const [assistant, setAssistant] = useState(false);
  const resume = useRef(false);
  const committed = useRef(false);
  const [mode, setMode] = useState<Mode>("ready");
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState("");
  const reduced = usePrefersReducedMotion();
  const api = window as SpeechWindow;
  const Recognition = api.SpeechRecognition ?? api.webkitSpeechRecognition;
  const canCloudRecord =
    isAccountScope(scope) && Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== "undefined";
  const canVoice = Boolean(Recognition) || canCloudRecord;
  const busy = mode === "starting" || mode === "listening";
  const review = mode === "review";

  function abort() {
    resume.current = false;
    const current = speech.current;
    speech.current = null;
    try {
      current?.abort();
    } catch {
      /* Already stopped by the browser. */
    }
    const activeClip = clip.current;
    clip.current = null;
    try {
      activeClip?.abort();
    } catch {
      /* Already stopped by the browser. */
    }
  }

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => {
      abort();
      el.close();
    };
  }, []);

  useEffect(() => {
    if (mode === "starting" || mode === "listening") {
      const timeout = setTimeout(
        () => {
          abort();
          setNotice(
            mode === "starting"
              ? "Check microphone permissions, then tap the orb to retry."
              : "Recording stopped. Tap the orb to continue.",
          );
          setMode("review");
        },
        mode === "starting" ? 12000 : 60000,
      );
      return () => clearTimeout(timeout);
    }
    if (mode !== "thinking") return;
    // Cloud Gemini transcription may take a few seconds; browser SpeechRecognition settles quickly.
    const timer = setTimeout(() => {
      abort();
      setNotice("Check the transcript before adding it.");
      setMode("review");
    }, clip.current ? 18000 : 4500);
    return () => clearTimeout(timer);
  }, [mode]);

  useEffect(() => {
    function hide() {
      if (document.hidden && (speech.current || clip.current)) {
        abort();
        setMode("review");
        setNotice("Microphone stopped while the app was in the background.");
      }
    }
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, []);

  function typeInstead() {
    abort();
    flushSync(() => setMode("review"));
    input.current?.focus();
  }

  function recordWithGemini() {
    if (clip.current || !canCloudRecord) return;
    input.current?.blur();
    const prefix = draft.trim();
    setMode("starting");
    setNotice("");
    clip.current = recordClip({
      started: () => setMode("listening"),
      thinking: () => setMode("thinking"),
      done: (text) => {
        clip.current = null;
        const combined = [prefix, text].filter(Boolean).join(" ").trim();
        setDraft(prepareTask(combined));
        if (!text) setNotice("No speech heard. Tap the orb to try again.");
        setMode("review");
      },
      error: (message) => {
        clip.current = null;
        setNotice(message);
        setMode("review");
      },
    });
  }

  function listen(local = false) {
    if (speech.current || clip.current) return;
    if ((!Recognition || preferClip.current) && canCloudRecord) {
      recordWithGemini();
      return;
    }
    if (!Recognition) return;
    input.current?.blur();
    const prefix = draft.trim();
    let heard = "";
    const combined = () => [prefix, heard].filter(Boolean).join(" ");
    const fallback = (message: string) => {
      abort();
      setNotice(message);
      setMode("review");
    };
    try {
      const session = new Recognition();
      speech.current = session;
      session.lang = navigator.language || "en-US";
      if (local) session.processLocally = true;
      session.interimResults = true;
      setMode("starting");
      setNotice("");
      session.onstart = () => {
        if (speech.current === session) setMode("listening");
      };
      session.onresult = ({ results }) => {
        if (speech.current !== session) return;
        heard = Array.from(results, (r) => r[0].transcript)
          .join(" ")
          .trim();
        setDraft(combined());
        if (results[results.length - 1]?.isFinal) setMode("thinking");
      };
      session.onerror = ({ error }) => {
        if (speech.current !== session) return;
        if (error === "network" && !local && !heard && "processLocally" in session) {
          abort();
          listen(true);
          return;
        }
        // On browsers where Google's SpeechRecognition service is unavailable (e.g. Helium/Brave),
        // seamlessly fall back to MediaRecorder + Gemini mew-capture when signed in.
        if (
          canCloudRecord &&
          !heard &&
          (error === "network" || error === "service-not-allowed")
        ) {
          preferClip.current = true;
          abort();
          recordWithGemini();
          return;
        }
        const hint = /Windows/.test(navigator.userAgent)
          ? "Click the text field and press Win + H."
          : "Use keyboard dictation or retry.";
        if (error === "not-allowed" || error === "service-not-allowed") {
          fallback("Allow microphone access in site settings, then tap the orb.");
        } else if (error === "audio-capture") {
          fallback("Check your selected microphone and system permissions, then retry.");
        } else if (error === "no-speech") {
          fallback("No speech heard. Tap the orb to try again.");
        } else {
          fallback("Speech service unavailable. " + hint);
        }
      };
      session.onend = () => {
        if (speech.current !== session) return;
        speech.current = null;
        setDraft(prepareTask(combined()));
        if (!heard) setNotice("No speech heard. Tap the orb to try again.");
        setMode("review");
      };
      session.start();
    } catch {
      if (canCloudRecord) {
        preferClip.current = true;
        abort();
        recordWithGemini();
        return;
      }
      fallback("Couldn’t start the microphone. Tap the orb to retry.");
    }
  }

  useEffect(() => {
    if (mode === "review" && resume.current) {
      resume.current = false;
      listen();
    }
  }, [mode]);

  function submit() {
    const text = prepareTask(draft);
    if (committed.current || !text || !review) return;
    committed.current = true;
    if (add(text)) dismiss();
    else {
      committed.current = false;
      setNotice("The page changed. Copy your draft before closing.");
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-label="Mew quick capture"
      className="mew-capture"
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          dismiss();
        }
      }}
      onClick={(e) => {
        if (e.target === dialog.current && !assistant && !draft) dismiss();
      }}
    >
      {assistant ? (
        <MewAssistant
          initial={draft}
          add={add}
          dismiss={dismiss}
          destination={destination}
          back={() => setAssistant(false)}
        />
      ) : (
        <div className="mew-pill">
          <button
            type="button"
            className="mew-orb"
            aria-label={
              mode === "thinking"
                ? "Continue listening"
                : busy
                  ? "Stop listening"
                  : canVoice
                    ? review && draft
                      ? "Continue listening"
                      : "Start listening"
                    : "Type a task"
            }
            onClick={() => {
              if (mode === "thinking") {
                resume.current = true;
                return;
              }
              if (busy) {
                if (mode === "starting") {
                  abort();
                  setMode("review");
                  return;
                }
                if (clip.current) {
                  clip.current.stop();
                  return;
                }
                setMode("thinking");
                try {
                  speech.current?.stop();
                } catch {
                  typeInstead();
                }
              } else if (canVoice) listen();
              else typeInstead();
            }}
          >
            <ThinkingOrb
              size={64}
              state={busy ? "listening" : mode === "thinking" ? "composing" : "working"}
              theme={document.documentElement.classList.contains("dark") ? "dark" : "light"}
              paused={reduced}
              aria-hidden="true"
            />
            {busy && <StopIcon weight="fill" size={13} className="mew-stop" />}
          </button>
          <div className="mew-copy">
            <div role="status" aria-live="polite">
              {review ? (
                <small title={destination}>Add to {destination}</small>
              ) : (
                <strong>
                  {mode === "ready"
                    ? "Mew"
                    : mode === "thinking"
                      ? "Thinking…"
                      : mode === "starting"
                        ? "Starting…"
                        : "Listening…"}
                </strong>
              )}
            </div>
            <input
              hidden={!review}
              aria-label="Task text"
              ref={input}
              value={draft}
              placeholder="What needs doing?"
              onChange={(e) => {
                setNotice("");
                setDraft(e.target.value);
              }}
              autoComplete="off"
              enterKeyHint="done"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) submit();
              }}
            />
            {mode === "ready" ? (
              <button type="button" className="mew-speak" onClick={canVoice ? () => listen() : typeInstead}>
                {canVoice ? "Tap to speak" : "Use keyboard"}
              </button>
            ) : (
              !review && <small>{draft || (busy ? "Tap to finish" : "Preparing task")}</small>
            )}
          </div>
          {review ? (
            <button
              type="button"
              className="mew-submit"
              aria-label="Add task"
              disabled={!draft.trim()}
              onClick={submit}
            >
              <ArrowUpIcon size={19} weight="bold" />
            </button>
          ) : (
            <button type="button" aria-label="Type a task instead" onClick={typeInstead}>
              <KeyboardIcon size={21} />
            </button>
          )}
          <button type="button" aria-label="Close Mew" onClick={dismiss}>
            <XIcon size={17} />
          </button>
          {(notice || (isAccountScope(scope) && (mode === "ready" || review))) && (
            <div className="mew-notice">
              {notice && <div role="alert">{notice}</div>}
              {isAccountScope(scope) && (mode === "ready" || review) && (
                <button className="mew-cloud" type="button" onClick={() => setAssistant(true)}>
                  Ask Mew · Gemini
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </dialog>
  );
}
