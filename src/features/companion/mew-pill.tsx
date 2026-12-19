import { capacity, readManualBlocks } from "./coach/capacity";
import { choices, clarify, pick, completionQuery, type Candidate } from "./coach/resolve";
import {
  ArrowCounterClockwiseIcon,
  ArrowSquareOutIcon,
  ArrowUpIcon,
  CalendarBlankIcon,
  CheckIcon,
  KeyboardIcon,
  MapPinIcon,
  SlidersHorizontalIcon,
  SparkleIcon,
  SpeakerHighIcon,
  SpeakerSlashIcon,
  StopIcon,
  TrashIcon,
  XIcon,
} from "@phosphor-icons/react";
import { getDefaultStore, useAtom } from "jotai";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import ThinkingOrb, { type OrbState } from "../../components/ui/thinking-orbs";
import { activeDocumentIndexAtom, documentsAtom } from "../../utils/atoms/multi-document";
import { haptic } from "../../utils/haptics";
import { usePrefersReducedMotion } from "../../utils/hooks/use-cursor-motion";
import { timeRange } from "../calendar/schedule";
import { logBodyWeightEntry, logCalorieEntry, logWorkoutEntry } from "../fitness/model";
import { goalsAtom } from "../goals/model";
import { dateKey } from "../pages/navigation";
import { accountIdFromScope, isAccountScope, scope } from "../sync/scope";
import { getSupabaseClient } from "../sync/supabase";
import { BatcatStaticSvg } from "./batcat-static";
import { encodeAudioForMew, type recordClip } from "./flash-dictation";
import {
  clearTodayMewSession,
  forgetMewMemory,
  loadMewMemories,
  readLocalMemories,
  readTodayMewSession,
  saveMewMemory,
  writeTodayMewSession,
} from "./memory-store";
import {
  MEMORY_BUCKET_LABELS,
  MEMORY_BUCKETS,
  type MemoryBucket,
  type MewMemoryItem,
  parseMemoryNote,
} from "./memory-utils";
import {
  type Answer,
  addProposalsWithUndo,
  applyDayPlanFromMew,
  buildLocalDayPlanFromWorkspace,
  buildMewContextSpark,
  completeTaskInWorkspace,
  contextForMew,
  controlFocusFromMew,
  createCalendarBlockFromMew,
  createPageFromMew,
  logGoalProgressFromMew,
  type MewPlannedBlock,
  type MewViewTarget,
  rescheduleCalendarBlockFromMew,
  rescheduleTaskFromMew,
  rolloverTasksFromMew,
  saveReflectionFromMew,
  setAmbienceFromMew,
  shouldSynthesizeLocalDayPlan,
  startFocusFromMew,
  taskLine,
} from "./mew-context";
import {
  type AsrSchool,
  computeDailyPrayerTimes,
  formatPrayerClock12h,
  PRAYER_CITY_PRESETS,
  type PrayerCalcMethod,
  prayerPrefsAtom,
  updatePrayerPrefs,
} from "./prayer-times";
import { retrieve } from "./retrieve";
import {
  MewVoicePlayer,
  resetCaptionsSessionState,
  type SmartVoiceTurnHandle,
  startSmartVoiceTurn,
} from "./voice-engine";
import "./mew-pill.css";

const LiveCat = lazy(() => import("./batcat-live-svg").catch(() => ({ default: BatcatStaticSvg })));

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

type Memory = MewMemoryItem;

type ExecutedBadge = {
  id: string;
  kind: "added" | "completed" | "opened" | "memory" | "warning";
  label: string;
  detail?: string;
  undone?: boolean;
  undo?: () => boolean | Promise<boolean>;
};

type PendingDayPlan = {
  date: string;
  blocks: MewPlannedBlock[];
  status: "pending" | "applying" | "applied" | "dismissed";
};

type ConversationTurn = {
  id: string;
  userText: string;
  reply: string;
  sources: ReturnType<typeof retrieve>;
  badges: ExecutedBadge[];
  pendingPlan?: PendingDayPlan;
  speechAudioBase64?: string;
  speechMimeType?: string;
  speechProvider?: "fish-audio" | "gemini-tts";
};

type MewPrefs = {
  voice: boolean;
  handsFree: boolean;
  share: boolean;
  search: boolean;
};

const PREFS_KEY = "sp:mew:prefs:v2";
const DEFAULT_PREFS: MewPrefs = {
  voice: true,
  handsFree: true,
  share: true,
  search: false,
};

function loadPrefs(): MewPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<MewPrefs>;
    return {
      voice: typeof parsed.voice === "boolean" ? parsed.voice : DEFAULT_PREFS.voice,
      handsFree: typeof parsed.handsFree === "boolean" ? parsed.handsFree : DEFAULT_PREFS.handsFree,
      share: typeof parsed.share === "boolean" ? parsed.share : DEFAULT_PREFS.share,
      search: typeof parsed.search === "boolean" ? parsed.search : DEFAULT_PREFS.search,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function savePrefs(next: MewPrefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function prepareTask(text: string) {
  const plain = text.trim().replace(/^- \[ \]\s*/, "");
  const candidate = plain.replace(
    /\s+(?:from\s+)?(\d{1,2}(?::\d\d)?)\s*([ap])\.?m\.?\s*(?:to|until|[-–])\s*(\d{1,2}(?::\d\d)?)\s*([ap])\.?m\.?$/i,
    " @$1$2m - @$3$4m",
  );
  return timeRange(candidate) ? candidate : plain;
}

function formatClockRange(start: string | null, end: string | null): string {
  if (!start) return "";
  const fmt = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    const suffix = h < 12 ? "AM" : "PM";
    const h12 = h % 12 || 12;
    return m ? `${h12}:${String(m).padStart(2, "0")} ${suffix}` : `${h12} ${suffix}`;
  };
  return end ? `${fmt(start)}–${fmt(end)}` : fmt(start);
}

function formatFriendlyDate(iso: string | null, destination: string): string {
  if (!iso) return destination;
  const today = dateKey(new Date());
  if (iso === today) return "Today";
  const tomorrowDate = new Date();
  tomorrowDate.setDate(tomorrowDate.getDate() + 1);
  if (iso === dateKey(tomorrowDate)) return "Tomorrow";
  return iso;
}

const VIEW_LABELS: Record<MewViewTarget, string> = {
  calendar: "Calendar",
  dashboard: "Dashboard",
  goals: "Goals",
  fitness: "Gym & Calories",
  unfinished: "Unfinished tasks",
  today: "Today",
  focus: "Focus timer",
  deepwork: "Deep Work",
};

const store = getDefaultStore();

function activeDocId() {
  return store.get(documentsAtom)[store.get(activeDocumentIndexAtom)]?.id;
}

async function clientForUser(owner: string | null) {
  const client = getSupabaseClient();
  if (!owner || !client) {
    throw new Error("Sign in required");
  }
  const { data } = await client.auth.getSession();
  const session = data.session;
  if (!session || session.user.id !== owner) {
    throw new Error("Sign in required");
  }
  // Proactively refresh expiring/expired JWT when resuming an older conversation or idle PWA tab
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof session.expires_at === "number" && session.expires_at - nowSec < 60) {
    try {
      await client.auth.refreshSession();
    } catch {
      // Fall through and let the invoke attempt handle auth status
    }
  }
  return client;
}

async function resolveOptionalClient(owner: string | null) {
  try {
    return await clientForUser(owner);
  } catch {
    return null;
  }
}

export type MewCaptureProps = {
  destination: string;
  add: (text: string) => boolean;
  readLiveContent?: () => string | null;
  applyContent?: (nextContent: string, userEvent?: string) => boolean;
  removeLines?: (lines: string[], ids: string[]) => boolean;
  completeLine?: (query: string, target?: Candidate) => { title: string; undo: () => boolean } | null;
  openView?: (target: MewViewTarget) => boolean;
  dismiss: () => void;
};

type Mode = "ready" | "starting" | "listening" | "thinking" | "speaking" | "review";

export function MewPill({
  destination,
  add,
  readLiveContent,
  applyContent,
  removeLines,
  completeLine,
  openView,
  dismiss,
}: MewCaptureProps) {
  const signedIn = isAccountScope(scope);
  const owner = accountIdFromScope(scope);

  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const orbWrapRef = useRef<HTMLButtonElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);

  // Voice & transport refs
  const speech = useRef<Dictation | null>(null);
  const clip = useRef<ReturnType<typeof recordClip> | null>(null);
  const smartTurn = useRef<SmartVoiceTurnHandle | null>(null);
  const requestCtrl = useRef<AbortController | null>(null);
  const playerRef = useRef<MewVoicePlayer | null>(null);
  const followUpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recentRef = useRef<{ question: string; reply: string }[]>([]);
  const resumeRef = useRef(false);
  const awaiting = useRef<Candidate[]>([]);
  const committedRef = useRef(false);
  const mountedRef = useRef(true);

  const [mode, setMode] = useState<Mode>("ready");
  const [draft, setDraft] = useState("");
  const [interim, setInterim] = useState("");
  const [notice, setNotice] = useState("");
  const [typingOpen, setTypingOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [prefs, setPrefs] = useState<MewPrefs>(() => loadPrefs());
  const [prayerPrefs] = useAtom(prayerPrefsAtom);
  const [locatingPrayer, setLocatingPrayer] = useState(false);
  const [prayerLocNote, setPrayerLocNote] = useState("");
  const [turns, setTurns] = useState<ConversationTurn[]>(() => {
    if (!signedIn || !owner) return [];
    return readTodayMewSession(owner).map((t) => ({
      id: t.id,
      userText: t.userText,
      reply: t.reply,
      sources: [],
      badges: [],
    }));
  });
  const [activeReplayId, setActiveReplayId] = useState<string | null>(null);
  const [savedMemories, setSavedMemories] = useState<Memory[]>(() => (owner ? readLocalMemories(owner) : []));
  const [memorySynced, setMemorySynced] = useState<boolean | null>(null);
  const [newMemory, setNewMemory] = useState("");
  const [savingMemory, setSavingMemory] = useState(false);
  const [fallbackTaskText, setFallbackTaskText] = useState("");

  const reduced = usePrefersReducedMotion();
  const api = window as SpeechWindow;
  const Recognition = api.SpeechRecognition ?? api.webkitSpeechRecognition;
  const canRecord = Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== "undefined";
  const canVoice = signedIn ? canRecord || Boolean(Recognition) : Boolean(Recognition);
  const busy = mode === "starting" || mode === "listening";
  const review = mode === "review";

  function getPlayer(): MewVoicePlayer {
    if (!playerRef.current) playerRef.current = new MewVoicePlayer();
    return playerRef.current;
  }

  function setAudioLevel(level: number) {
    orbWrapRef.current?.style.setProperty("--mew-level", level.toFixed(3));
  }

  function clearFollowUp() {
    if (followUpTimer.current) {
      clearTimeout(followUpTimer.current);
      followUpTimer.current = null;
    }
  }

  function updatePref<K extends keyof MewPrefs>(key: K, value: MewPrefs[K]) {
    setPrefs((prev) => {
      const next = { ...prev, [key]: value };
      savePrefs(next);
      return next;
    });
  }

  function abortAllAudioAndNetwork() {
    clearFollowUp();
    resumeRef.current = false;
    requestCtrl.current?.abort();
    requestCtrl.current = null;

    const currentSpeech = speech.current;
    speech.current = null;
    try {
      currentSpeech?.abort();
    } catch {
      /* Already stopped by browser */
    }

    const activeClip = clip.current;
    clip.current = null;
    try {
      activeClip?.abort();
    } catch {
      /* Already stopped */
    }

    const activeSmart = smartTurn.current;
    smartTurn.current = null;
    try {
      activeSmart?.abort();
    } catch {
      /* Already stopped */
    }

    playerRef.current?.stop();
    setAudioLevel(0);
    setActiveReplayId(null);
  }

  useLayoutEffect(() => {
    mountedRef.current = true;
    const el = dialog.current;
    el?.showModal();
    return () => {
      mountedRef.current = false;
      abortAllAudioAndNetwork();
      playerRef.current?.dispose();
      playerRef.current = null;
      el?.close();
    };
  }, []);

  // Hydrate same-day recent exchanges into ref & load/sync memories on open
  useEffect(() => {
    if (!signedIn || !owner) return;
    if (!recentRef.current.length) {
      const restored = readTodayMewSession(owner);
      if (restored.length) {
        recentRef.current = restored.map((t) => ({
          question: t.userText.slice(0, 450),
          reply: t.reply.slice(0, 350),
        }));
      }
    }
    let active = true;
    void loadMewMemories(owner, () => resolveOptionalClient(owner)).then(({ items, synced }) => {
      if (!active) return;
      setSavedMemories(items);
      setMemorySynced(synced);
    });
    return () => {
      active = false;
    };
  }, [signedIn, owner]);

  // Auto-scroll conversation feed smoothly when new turns arrive
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? "auto" : "smooth" });
  }, [turns, interim, reduced]);

  // Cleanly tear down & recycle audio hardware across app backgrounding / resume so
  // returning to an existing conversation NEVER gets stuck on an interrupted AudioContext
  // or muted OS microphone session ("No speech detected").
  useEffect(() => {
    const resetAudioHardware = () => {
      abortAllAudioAndNetwork();
      playerRef.current?.dispose();
      playerRef.current = null;
      resetCaptionsSessionState();
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        const wasActive = Boolean(
          speech.current || clip.current || smartTurn.current || requestCtrl.current || mode !== "ready",
        );
        resetAudioHardware();
        if (wasActive) {
          setMode(signedIn ? "ready" : "review");
          if (!signedIn) setNotice("Microphone stopped while the app was in the background.");
        }
      } else {
        // Returning to foreground: ensure zero stale audio contexts or dead handles linger
        playerRef.current?.dispose();
        playerRef.current = null;
        resetCaptionsSessionState();
        if (
          !smartTurn.current &&
          !requestCtrl.current &&
          (mode === "starting" || mode === "listening" || mode === "speaking")
        ) {
          setMode(signedIn ? "ready" : "review");
        }
      }
    };

    const onPageHide = () => {
      resetAudioHardware();
    };

    const onPageShow = () => {
      playerRef.current?.dispose();
      playerRef.current = null;
      resetCaptionsSessionState();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [mode, signedIn]);

  // Safety timeouts for signed-out dictation or stuck connecting states
  useEffect(() => {
    if (mode === "starting") {
      const t = setTimeout(() => {
        abortAllAudioAndNetwork();
        setNotice("Check microphone permissions, then tap the orb to retry.");
        setMode(signedIn ? "ready" : "review");
      }, 12000);
      return () => clearTimeout(t);
    }
    if (!signedIn && mode === "listening") {
      const t = setTimeout(() => {
        abortAllAudioAndNetwork();
        setNotice("Recording stopped. Tap the orb to continue.");
        setMode("review");
      }, 60000);
      return () => clearTimeout(t);
    }
    if (!signedIn && mode === "thinking") {
      const t = setTimeout(() => {
        abortAllAudioAndNetwork();
        setNotice("Check the transcript before adding it.");
        setMode("review");
      }, 4500);
      return () => clearTimeout(t);
    }
    if (signedIn && mode === "thinking") {
      const t = setTimeout(() => {
        abortAllAudioAndNetwork();
        setNotice("Mew took too long to respond. Tap the orb to try again.");
        setMode("ready");
      }, 30000);
      return () => clearTimeout(t);
    }
    if (mode === "speaking") {
      const t = setTimeout(() => {
        playerRef.current?.stop();
        setAudioLevel(0);
        setActiveReplayId(null);
        setMode("ready");
      }, 50000);
      return () => clearTimeout(t);
    }
  }, [mode, signedIn]);

  // ==========================================================================
  // SMART AGENT EXECUTION (Signed-In Unified Voice & Text Engine)
  // ==========================================================================

  async function saveMemoryDirect(
    noteText: string,
    requestedBucket?: MemoryBucket,
  ): Promise<{
    ok: boolean;
    synced?: boolean;
    bucket?: MemoryBucket;
    displayText?: string;
    undo?: () => Promise<boolean>;
  }> {
    if (!owner) return { ok: false };
    const res = await saveMewMemory(owner, noteText, requestedBucket, () => resolveOptionalClient(owner));
    if (mountedRef.current) {
      setSavedMemories(res.items);
      setMemorySynced(res.synced);
    }
    return {
      ok: res.ok,
      synced: res.synced,
      bucket: res.bucket,
      displayText: res.displayText,
      undo: res.undo
        ? async () => {
            const ok = await res.undo?.();
            if (mountedRef.current && owner) {
              setSavedMemories(readLocalMemories(owner));
            }
            return Boolean(ok);
          }
        : undefined,
    };
  }

  async function speakReplyAudio(
    replyText: string,
    audio?: { base64?: string; mimeType?: string },
    turnId?: string,
  ): Promise<boolean> {
    if (!replyText) return false;
    const player = getPlayer();
    setMode("speaking");
    if (turnId) setActiveReplayId(turnId);

    let outcome: "completed" | "interrupted" | "error" = "error";
    if (audio?.base64 && audio?.mimeType) {
      outcome = await player.playBase64Audio(audio.base64, audio.mimeType, {
        onLevel: setAudioLevel,
      });
    }
    if (outcome === "error" && mountedRef.current && playerRef.current) {
      outcome = await player.speakFallback(replyText, {
        onLevel: setAudioLevel,
      });
    }

    if (mountedRef.current) {
      setAudioLevel(0);
      setActiveReplayId(null);
    }
    return outcome === "completed";
  }

  async function replayTurn(turn: ConversationTurn) {
    getPlayer().unlock();
    if (activeReplayId === turn.id && mode === "speaking") {
      getPlayer().stop();
      setMode("ready");
      setActiveReplayId(null);
      return;
    }
    clearFollowUp();
    getPlayer().stop();

    let audioBase64 = turn.speechAudioBase64;
    let mimeType = turn.speechMimeType;

    // On-demand neural TTS fetch if this turn was previously fetched without audio
    if (!audioBase64 && signedIn) {
      try {
        const client = await clientForUser(owner);
        const { data } = await client.functions.invoke<{
          speechAudioBase64?: string;
          speechMimeType?: string;
          speechProvider?: "fish-audio" | "gemini-tts";
        }>("mew-capture", {
          body: {
            ttsText: turn.reply,
            locale: navigator.language,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            localDate: dateKey(new Date()),
          },
        });
        if (data?.speechAudioBase64 && data?.speechMimeType) {
          audioBase64 = data.speechAudioBase64;
          mimeType = data.speechMimeType;
          setTurns((prev) =>
            prev.map((t) =>
              t.id === turn.id
                ? {
                    ...t,
                    speechAudioBase64: audioBase64,
                    speechMimeType: mimeType,
                    speechProvider: data.speechProvider,
                  }
                : t,
            ),
          );
        }
      } catch {
        // Fall through smoothly to browser speech
      }
    }

    if (!mountedRef.current) return;
    await speakReplyAudio(turn.reply, { base64: audioBase64, mimeType }, turn.id);
    if (mountedRef.current) setMode("ready");
  }

  async function executeAgentTurn(payload: {
    text?: string;
    audioBlob?: Blob;
    interimText?: string;
    originWasVoice: boolean;
  }) {
    if (requestCtrl.current) return;
    clearFollowUp();
    getPlayer().stop();
    setNotice("");
    setFallbackTaskText("");
    setInterim("");
    setMode("thinking");

    const controller = new AbortController();
    requestCtrl.current = controller;
    const signal = controller.signal;
    let timedOut = false;
    const networkTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 26000);
    const locale = navigator.language || "en-US";
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const localDate = dateKey(new Date());

    try {
      // Use already-loaded/cached local memories immediately (0ms) instead of blocking every turn
      // on a redundant Supabase REST round-trip; refresh cloud memories in the background if needed.
      const notes = savedMemories.length > 0 ? savedMemories : owner ? readLocalMemories(owner) : [];
      const [client, manual, encoded] = await Promise.all([
        clientForUser(owner),
        prefs.share ? readManualBlocks() : Promise.resolve(null),
        payload.audioBlob ? encodeAudioForMew(payload.audioBlob) : Promise.resolve(null),
      ]);
      if (owner && !memorySynced) {
        void loadMewMemories(owner, async () => client).then(({ items, synced }) => {
          if (!mountedRef.current) return;
          setSavedMemories(items);
          setMemorySynced(synced);
        });
      }
      const availability = prefs.share
        ? capacity(store.get(documentsAtom), manual, notes, new Date(), prayerPrefs).snapshot()
        : undefined;
      if (signal.aborted) return;

      let requestBody: Record<string, unknown>;
      let sources: ReturnType<typeof retrieve> = [];

      if (payload.audioBlob) {
        const interimFallback = payload.interimText?.trim() ?? "";
        if (!encoded) {
          if (interimFallback) {
            sources = prefs.search ? retrieve(store.get(documentsAtom), interimFallback) : [];
            requestBody = {
              text: interimFallback,
              locale,
              timeZone,
              localDate,
              wantAudio: prefs.voice,
              assistant: {
                ...contextForMew(prefs.share, { availability, queryText: interimFallback, memories: notes, sources }),
                recent: recentRef.current,
              },
            };
          } else {
            playerRef.current?.dispose();
            playerRef.current = null;
            requestCtrl.current = null;
            setMode("ready");
            setNotice("Didn’t catch that — tap the orb to speak again.");
            return;
          }
        } else if (prefs.search && !interimFallback) {
          const { data: txData, error: txErr } = await client.functions.invoke<Answer>("mew-capture", {
            signal,
            body: {
              audioBase64: encoded.audioBase64,
              mimeType: encoded.mimeType,
              locale,
              timeZone,
              localDate,
            },
          });
          if (signal.aborted) return;
          if (txErr || typeof txData?.transcript !== "string") throw txErr ?? new Error("Transcription unavailable");
          const spoken = txData.transcript.trim();
          if (!spoken) {
            playerRef.current?.dispose();
            playerRef.current = null;
            requestCtrl.current = null;
            setMode("ready");
            setNotice("Didn’t catch that — tap the orb to speak again.");
            return;
          }
          sources = retrieve(store.get(documentsAtom), spoken);
          requestBody = {
            text: spoken,
            locale,
            timeZone,
            localDate,
            wantAudio: prefs.voice,
            assistant: {
              ...contextForMew(prefs.share, { availability, queryText: spoken, memories: notes, sources }),
              recent: recentRef.current,
            },
          };
        } else {
          if (prefs.search && interimFallback) {
            sources = retrieve(store.get(documentsAtom), interimFallback);
          }
          requestBody = {
            audioBase64: encoded.audioBase64,
            mimeType: encoded.mimeType,
            locale,
            timeZone,
            localDate,
            wantAudio: prefs.voice,
            assistant: {
              ...contextForMew(prefs.share, {
                availability,
                queryText: interimFallback || undefined,
                memories: notes,
                sources,
              }),
              recent: recentRef.current,
            },
          };
        }
      } else {
        const cleanedText = (payload.text ?? "").trim();
        if (!cleanedText) {
          requestCtrl.current = null;
          setMode("ready");
          return;
        }
        if (cleanedText.length > 2000) {
          requestCtrl.current = null;
          setMode("ready");
          setNotice("Shorten your message to 2,000 characters.");
          return;
        }
        sources = prefs.search ? retrieve(store.get(documentsAtom), cleanedText) : [];
        requestBody = {
          text: cleanedText,
          locale,
          timeZone,
          localDate,
          wantAudio: prefs.voice,
          assistant: {
            ...contextForMew(prefs.share, { availability, queryText: cleanedText, memories: notes, sources }),
            recent: recentRef.current,
          },
        };
      }

      const turnStartedAt = Date.now();
      let { data, error } = await client.functions.invoke<Answer>("mew-capture", {
        signal,
        body: requestBody,
      });
      if (signal.aborted) return;
      // Transparently refresh JWT & retry once on 401 so returning to an existing conversation never breaks
      let invokeStatus = (error as { context?: Response } | null)?.context?.status;
      if (invokeStatus === 401) {
        const refreshed = await client.auth.refreshSession().catch(() => null);
        if (!signal.aborted && refreshed?.data?.session?.access_token) {
          const retryAuth = await client.functions.invoke<Answer>("mew-capture", {
            signal,
            body: requestBody,
          });
          data = retryAuth.data;
          error = retryAuth.error;
          invokeStatus = (error as { context?: Response } | null)?.context?.status;
        }
      }
      // Retry once transparently on transient 502/503 upstream hiccups if we still have plenty of time
      if (
        !signal.aborted &&
        (invokeStatus === 502 || invokeStatus === 503) &&
        Date.now() - turnStartedAt < 10_000
      ) {
        await new Promise((r) => setTimeout(r, 300));
        if (!signal.aborted) {
          const retryTransient = await client.functions.invoke<Answer>("mew-capture", {
            signal,
            body: requestBody,
          });
          data = retryTransient.data;
          error = retryTransient.error;
        }
      }
      if (signal.aborted) return;
      if (error || !data || !Array.isArray(data.tasks)) throw error ?? new Error("Invalid response");

      // If audio came back empty (e.g., transient OS mic mute after returning from background)
      // but live captions already captured real speech, transparently retry with the text!
      const fallbackCaption = payload.audioBlob ? (payload.interimText?.trim() ?? "") : "";
      if (!data.transcript?.trim() && fallbackCaption) {
        sources = prefs.search ? retrieve(store.get(documentsAtom), fallbackCaption) : [];
        const retry = await client.functions.invoke<Answer>("mew-capture", {
          signal,
          body: {
            text: fallbackCaption,
            locale,
            timeZone,
            localDate,
            wantAudio: prefs.voice,
            assistant: {
              ...contextForMew(prefs.share, { availability, queryText: fallbackCaption, memories: notes, sources }),
              recent: recentRef.current,
            },
          },
        });
        if (signal.aborted) return;
        if (!retry.error && retry.data && Array.isArray(retry.data.tasks)) {
          data = retry.data;
          error = retry.error;
        }
      }
      clearTimeout(networkTimer);

      const transcript = payload.text?.trim() || data.transcript?.trim() || "";
      if (!transcript) {
        // Recycle AudioContext so the next orb tap starts with a completely clean audio session
        playerRef.current?.dispose();
        playerRef.current = null;
        requestCtrl.current = null;
        setMode("ready");
        setNotice("No speech detected. Tap the orb to try again.");
        return;
      }

      // 1. SMART AGENT EXECUTION — Automatically perform unambiguous actions with 1-tap Undo!
      const badges: ExecutedBadge[] = [];
      let pendingPlan: PendingDayPlan | undefined;
      let openedFullscreenView = false;

      let completionReply = "";
      const previous = awaiting.current;
      awaiting.current = [];
      const selected = pick(previous, transcript);
      const localQuery = completionQuery(transcript, "");
      const ambiguous =
        localQuery && choices(store.get(documentsAtom), activeDocId() ?? "", localDate, localQuery).length > 1;
      if (selected || ambiguous) {
        data.actions = [{ type: "complete_task", query: selected?.title ?? localQuery }];
        data.tasks = [];
        data.clarification = null;
      }
      if (data.tasks.length > 0 && !data.clarification) {
        const goalData = store.get(goalsAtom);
        const aliases = [...goalData.categories, ...goalData.goals.filter((g) => !g.archived)].map((x) => x.alias);
        const formatted = data.tasks.map((item) => ({
          item,
          line: taskLine(item, aliases),
        }));
        const valid = formatted.filter((x): x is { item: Answer["tasks"][number]; line: string } => Boolean(x.line));
        const invalid = formatted.filter((x) => !x.line);

        const docId = activeDocId();
        if (valid.length > 0 && docId) {
          const pages = store.get(documentsAtom);
          const conflict = prefs.share
            ? capacity(pages, manual, notes, new Date(), prayerPrefs).conflict(
                valid.map((v) => ({ date: v.item.date, line: v.line })),
                pages.find((p) => p.id === docId)?.dateKey,
              )
            : null;
          const result = addProposalsWithUndo(
            valid.map((v) => ({ line: v.line, date: v.item.date })),
            docId,
            add,
            removeLines,
            applyContent,
          );
          if (result.ok) {
            if (conflict) completionReply = "Added as requested. " + conflict;
            const summary = valid
              .map((v) => {
                const when = [
                  formatFriendlyDate(v.item.date, destination),
                  formatClockRange(v.item.start, v.item.end),
                  v.item.alias ? `#${v.item.alias}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ");
                return when ? `${v.item.title} (${when})` : v.item.title;
              })
              .join(", ");
            badges.push({
              id: crypto.randomUUID(),
              kind: "added",
              label: valid.length === 1 ? `Added ${valid[0].item.title}` : `Added ${valid.length} tasks`,
              detail:
                valid.length === 1
                  ? [
                      formatFriendlyDate(valid[0].item.date, destination),
                      formatClockRange(valid[0].item.start, valid[0].item.end),
                      valid[0].item.alias ? `#${valid[0].item.alias}` : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : summary,
              undo: result.undo,
            });
          } else {
            badges.push({
              id: crypto.randomUUID(),
              kind: "warning",
              label: "Couldn’t write to this page",
              detail: "Check dates, Trash, or open code fences.",
            });
          }
        }
        if (invalid.length > 0) {
          badges.push({
            id: crypto.randomUUID(),
            kind: "warning",
            label: "Needs a quick detail",
            detail: `${invalid.map((x) => x.item.title).join(", ")} — check time range or category.`,
          });
        }
      }

      if (data.actions?.length) {
        for (const action of data.actions) {
          if (action.type === "complete_task") {
            const query = selected?.title ?? completionQuery(transcript, action.query);
            const options = choices(store.get(documentsAtom), activeDocId() ?? "", localDate, query);
            const match = selected
              ? options.find((o) => o.id === selected.id && o.page === selected.page && o.title === selected.title)
              : options.length === 1
                ? options[0]
                : undefined;
            if (!match) {
              awaiting.current = options;
              completionReply = clarify(options);
              continue;
            }
            const done = completeTaskInWorkspace(match.title, completeLine, match);
            if (!done.ok) {
              completionReply = "That task changed. Please check the page and try again.";
            } else if (selected || !data.reply?.trim()) {
              completionReply = "Alhamdulillah, checked off " + match.title + ".";
            }
            if (done.ok && done.matchedTitle) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "completed",
                label: `Completed ${done.matchedTitle}`,
                undo: done.undo,
              });
            }
          } else if (action.type === "open_view" && openView) {
            if (openView(action.target)) {
              openedFullscreenView = action.target !== "today";
              badges.push({
                id: crypto.randomUUID(),
                kind: "opened",
                label: `Opened ${VIEW_LABELS[action.target]}`,
              });
            }
          } else if (action.type === "create_calendar_block") {
            const pages = store.get(documentsAtom);
            const blockDate = action.date ?? localDate;
            const timeLine = `${action.title} ${formatClockRange(action.start, action.end)}`;
            const conflict = prefs.share
              ? capacity(pages, manual, notes, new Date(), prayerPrefs).conflict(
                  [
                    {
                      date: blockDate,
                      line:
                        taskLine(
                          { title: action.title, date: blockDate, start: action.start, end: action.end },
                          [],
                        ) ?? action.title,
                    },
                  ],
                  blockDate,
                )
              : null;
            const res = await createCalendarBlockFromMew({
              title: action.title,
              date: blockDate,
              start: action.start,
              end: action.end,
            });
            if (res.ok && res.block) {
              if (conflict) completionReply = `Scheduled ${timeLine}. ${conflict}`;
              badges.push({
                id: crypto.randomUUID(),
                kind: "added",
                label: `Blocked ${res.block.title}`,
                detail: [formatFriendlyDate(res.block.date, "Today"), formatClockRange(action.start, action.end)]
                  .filter(Boolean)
                  .join(" · "),
                undo: res.undo,
              });
            } else {
              badges.push({
                id: crypto.randomUUID(),
                kind: "warning",
                label: "Couldn’t add calendar block",
                detail: "Check start and end times.",
              });
            }
          } else if (action.type === "reschedule_task") {
            const res = rescheduleTaskFromMew(action, activeDocId() ?? "", applyContent, readLiveContent);
            if (res.ok) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "added",
                label: `Moved ${res.matchedTitle ?? "task"}`,
                detail: [
                  res.targetDate ? formatFriendlyDate(res.targetDate, destination) : "",
                  res.timeLabel ?? "",
                ]
                  .filter(Boolean)
                  .join(" · "),
                undo: res.undo,
              });
            } else if (res.ambiguous) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "warning",
                label: "Multiple tasks matched",
                detail: `Specify which task to reschedule for “${action.query}”.`,
              });
            } else {
              badges.push({
                id: crypto.randomUUID(),
                kind: "warning",
                label: "Couldn’t find that task",
                detail: `No open match for “${action.query}”.`,
              });
            }
          } else if (action.type === "rollover_tasks") {
            const res = rolloverTasksFromMew(action, activeDocId() ?? "", applyContent);
            if (res.ok && res.count > 0) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "added",
                label: `Moved ${res.count} ${res.categoryLabel ? `${res.categoryLabel} ` : ""}task${res.count === 1 ? "" : "s"}`,
                detail: `to ${formatFriendlyDate(res.toDate ?? null, destination)}`,
                undo: res.undo,
              });
            } else {
              badges.push({
                id: crypto.randomUUID(),
                kind: "warning",
                label: "No open tasks to move",
                detail: action.category ? `Nothing open under ${action.category}.` : "Nothing open on that page.",
              });
            }
          } else if (action.type === "reschedule_calendar_block") {
            const res = await rescheduleCalendarBlockFromMew(action, activeDocId() ?? "", applyContent);
            if (res.ok) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "added",
                label: `Moved ${res.title ?? "block"}`,
                detail: [
                  res.date ? formatFriendlyDate(res.date, "Today") : "",
                  res.timeLabel ?? "",
                ]
                  .filter(Boolean)
                  .join(" · "),
                undo: res.undo,
              });
            } else {
              badges.push({
                id: crypto.randomUUID(),
                kind: "warning",
                label: res.ambiguous ? "Multiple blocks matched" : "Couldn’t find that block",
                detail: `Check the block title or time for “${action.query}”.`,
              });
            }
          } else if (action.type === "plan_day_blocks" && action.blocks.length > 0) {
            pendingPlan = {
              date: action.date ?? localDate,
              blocks: action.blocks.slice(0, 16),
              status: "pending",
            };
          } else if (action.type === "save_reflection") {
            const res = saveReflectionFromMew(action, activeDocId() ?? "", applyContent);
            if (res.ok) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "memory",
                label: "Saved Muhasabah reflection",
                detail: formatFriendlyDate(res.date ?? null, "Today"),
                undo: res.undo,
              });
            }
          } else if (action.type === "log_calories") {
            const res = logCalorieEntry({
              calories: action.calories,
              proteinG: action.proteinG,
              label: action.label,
              date: action.date,
            });
            badges.push({
              id: crypto.randomUUID(),
              kind: "added",
              label: `Logged ${res.entry.calories.toLocaleString()} kcal`,
              detail: [res.entry.label, res.entry.proteinG ? `${res.entry.proteinG}g protein` : "", res.entry.date]
                .filter(Boolean)
                .join(" · "),
              undo: res.undo,
            });
          } else if (action.type === "log_workout") {
            const res = logWorkoutEntry({
              exercise: action.exercise,
              weightLbs: action.weightLbs,
              sets: action.sets,
              reps: action.reps,
              date: action.date,
            });
            badges.push({
              id: crypto.randomUUID(),
              kind: "added",
              label: `Logged ${res.entry.exercise} · ${res.entry.weightLbs} lbs`,
              detail: `${res.entry.sets}×${res.entry.reps} · ${res.entry.date}`,
              undo: res.undo,
            });
          } else if (action.type === "log_bodyweight") {
            const res = logBodyWeightEntry({
              weightLbs: action.weightLbs,
              date: action.date,
            });
            badges.push({
              id: crypto.randomUUID(),
              kind: "added",
              label: `Logged body weight · ${res.entry.weightLbs} lbs`,
              detail: res.entry.date,
              undo: res.undo,
            });
          } else if (action.type === "start_focus") {
            const res = startFocusFromMew(action.minutes, action.label);
            if (res.ok && res.minutes) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "opened",
                label: `Started ${res.minutes}m ${action.deepWork ? "Deep Work" : "Focus"}`,
                detail: res.label,
                undo: res.undo,
              });
            } else if (res.alreadyRunning) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "warning",
                label: "Focus timer already active",
                detail: "Finish or pause your current session first.",
              });
            }
          } else if (action.type === "control_focus") {
            const res = controlFocusFromMew(action.command);
            if (res.ok && res.label) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "opened",
                label: res.label,
                undo: res.undo,
              });
            }
          } else if (action.type === "set_ambience") {
            const res = await setAmbienceFromMew(action.sound);
            if (res.ok && res.label) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "opened",
                label: res.label,
                undo: res.undo,
              });
            }
          } else if (action.type === "create_page") {
            const res = createPageFromMew(action.title);
            if (res.ok && res.title) {
              badges.push({
                id: crypto.randomUUID(),
                kind: res.existed ? "opened" : "added",
                label: res.existed ? `Opened ${res.title}` : `Created page ${res.title}`,
                undo: res.undo,
              });
            }
          } else if (action.type === "log_goal") {
            const res = logGoalProgressFromMew(action.goal, action.amount, action.date);
            if (res.ok && res.goalName) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "added",
                label: `Logged ${res.amount?.toLocaleString()} ${res.unit ?? ""} · ${res.goalName}`.trim(),
                detail: res.date,
                undo: res.undo,
              });
            } else if (res.ambiguous) {
              badges.push({
                id: crypto.randomUUID(),
                kind: "warning",
                label: "Multiple goals matched",
                detail: `Specify which goal for “${action.goal}”.`,
              });
            }
          }
        }
      }

      // Guaranteed safety net: if the user asked to plan their day / add focus blocks (or Mew
      // claimed it mapped them out) and no `plan_day_blocks` card arrived, build a salah-aware plan locally!
      if (
        !pendingPlan &&
        !badges.some((b) => b.kind === "added") &&
        shouldSynthesizeLocalDayPlan(transcript, data.reply)
      ) {
        const synthesized = buildLocalDayPlanFromWorkspace(localDate, activeDocId() ?? "", transcript, readLiveContent);
        if (synthesized && synthesized.blocks.length > 0) {
          pendingPlan = {
            date: synthesized.date,
            blocks: synthesized.blocks,
            status: "pending",
          };
        }
      }

      if (data.memory) {
        const memRes = await saveMemoryDirect(data.memory, data.memoryBucket);
        if (memRes.ok) {
          badges.push({
            id: crypto.randomUUID(),
            kind: "memory",
            label: memRes.bucket ? `Saved to ${MEMORY_BUCKET_LABELS[memRes.bucket]}` : "Remembered",
            detail: memRes.displayText ?? data.memory,
            undo: memRes.undo,
          });
        }
      }

      if (data.forgetMemory && owner) {
        const forgot = await forgetMewMemory(owner, data.forgetMemory, () => resolveOptionalClient(owner));
        if (mountedRef.current) {
          setSavedMemories(forgot.items);
          setMemorySynced(forgot.synced);
        }
        if (forgot.ok && forgot.forgottenText) {
          badges.push({
            id: crypto.randomUUID(),
            kind: "memory",
            label: "Forgot memory",
            detail: forgot.forgottenText,
            undo: forgot.undo
              ? async () => {
                  const ok = await forgot.undo?.();
                  if (mountedRef.current && owner) setSavedMemories(readLocalMemories(owner));
                  return Boolean(ok);
                }
              : undefined,
          });
        }
      }

      if (completionReply) {
        data.speechAudioBase64 = undefined;
        data.speechMimeType = undefined;
        data.speechProvider = undefined;
        data.endConversation = false;
      }
      const replyText =
        completionReply ||
        [data.reply, data.clarification].filter((x, i, a): x is string => Boolean(x) && a.indexOf(x) === i).join(" ") ||
        (badges.length ? "Done." : "I’m here — what’s next?");

      recentRef.current = [
        ...recentRef.current,
        { question: transcript.slice(0, 320), reply: replyText.slice(0, 260) },
      ].slice(-5);

      const turnId = crypto.randomUUID();
      const newTurn: ConversationTurn = {
        id: turnId,
        userText: transcript,
        reply: replyText,
        sources,
        badges,
        ...(pendingPlan ? { pendingPlan } : {}),
        speechAudioBase64: data.speechAudioBase64,
        speechMimeType: data.speechMimeType,
        speechProvider: data.speechProvider,
      };

      setTurns((prev) => {
        const next = [...prev.slice(-11), newTurn];
        if (owner) {
          writeTodayMewSession(
            owner,
            next.map((t) => ({ id: t.id, userText: t.userText, reply: t.reply })),
          );
        }
        return next;
      });
      setDraft("");
      requestCtrl.current = null;
      if (badges.some((b) => b.kind === "added" || b.kind === "completed" || b.kind === "memory")) {
        haptic("success");
      }

      // 2. SPEAK REPLY NATURALLY & CONTINUE REAL-TIME CONVERSATION!
      if (prefs.voice && replyText) {
        const finishedCleanly = await speakReplyAudio(
          replyText,
          { base64: data.speechAudioBase64, mimeType: data.speechMimeType },
          turnId,
        );
        if (!mountedRef.current) return;

        if (openedFullscreenView && finishedCleanly) {
          dismiss();
          return;
        }

        // Hands-free conversational turn-taking (like Gemini Voice Mode!)
        if (
          finishedCleanly &&
          prefs.handsFree &&
          payload.originWasVoice &&
          !data.endConversation &&
          !openedFullscreenView &&
          canRecord &&
          !settingsOpen
        ) {
          setMode("ready");
          followUpTimer.current = setTimeout(() => {
            if (mountedRef.current && !smartTurn.current && !requestCtrl.current) {
              startSignedInListening({ isFollowUp: true });
            }
          }, 360);
          return;
        }
      } else if (openedFullscreenView) {
        followUpTimer.current = setTimeout(() => {
          if (mountedRef.current) dismiss();
        }, 900);
      }

      if (mountedRef.current) setMode("ready");
    } catch (err) {
      clearTimeout(networkTimer);
      if (signal.aborted && !timedOut) return;
      requestCtrl.current = null;
      const status = (err as { context?: Response })?.context?.status;
      const isAuthErr = status === 401 || status === 403 || (err instanceof Error && err.message === "Sign in required");
      if (payload.text?.trim()) {
        setFallbackTaskText(payload.text.trim());
      }
      setNotice(
        timedOut
          ? "Mew timed out waiting for a reply. Tap the orb to retry."
          : status === 429
            ? "Mew reached its rate limit. Try again in a moment."
            : isAuthErr
              ? "Session expired. Please sign in again and retry."
              : "Mew couldn’t reach the coach right now. Tap the orb to retry.",
      );
      setMode("ready");
    }
  }

  function startSignedInListening(opts: { isFollowUp?: boolean } = {}) {
    if (smartTurn.current || requestCtrl.current) return;
    clearFollowUp();
    if (!opts.isFollowUp) haptic("medium");
    getPlayer().unlock();
    getPlayer().stop();
    setNotice("");
    setInterim("");
    setTypingOpen(false);
    setSettingsOpen(false);

    if (!canRecord) {
      // Rare browser without MediaRecorder: fall back to Web Speech API -> Mew text turn
      if (!Recognition) {
        setTypingOpen(true);
        return;
      }
      startSignedOutSpeech(false, (heard) => {
        if (heard) void executeAgentTurn({ text: heard, originWasVoice: true });
        else setMode("ready");
      });
      return;
    }

    setMode("starting");
    smartTurn.current = startSmartVoiceTurn({
      autoVad: prefs.handsFree,
      noSpeechTimeoutMs: opts.isFollowUp ? 7500 : 14000,
      silenceAfterSpeechMs: 1250,
      onStarted: () => {
        if (mountedRef.current) setMode("listening");
      },
      onLevel: setAudioLevel,
      onInterim: (text) => {
        if (mountedRef.current) setInterim(text);
      },
      onCaptured: (blob, interimText) => {
        smartTurn.current = null;
        if (mountedRef.current) {
          void executeAgentTurn({ audioBlob: blob, interimText, originWasVoice: true });
        }
      },
      onNoSpeech: () => {
        smartTurn.current = null;
        if (mountedRef.current) {
          setInterim("");
          setMode("ready");
          if (!opts.isFollowUp) {
            setNotice("No speech heard. Tap the orb to try again.");
          }
        }
      },
      onError: (msg) => {
        smartTurn.current = null;
        if (mountedRef.current) {
          setInterim("");
          setMode("ready");
          setNotice(msg);
        }
      },
    });
  }

  async function handleApplyDayPlan(turnId: string) {
    const turn = turns.find((t) => t.id === turnId);
    const plan = turn?.pendingPlan;
    if (!plan || plan.status !== "pending") return;
    haptic("medium");
    setTurns((prev) =>
      prev.map((t) => (t.id === turnId && t.pendingPlan ? { ...t, pendingPlan: { ...t.pendingPlan, status: "applying" } } : t)),
    );
    const res = await applyDayPlanFromMew(
      { date: plan.date, blocks: plan.blocks },
      activeDocId() ?? "",
      applyContent,
      readLiveContent,
    );
    if (!mountedRef.current) return;
    if (res.ok) {
      haptic("success");
      const appliedBadge: ExecutedBadge = {
        id: crypto.randomUUID(),
        kind: "added",
        label: `Applied ${res.appliedCount} planned block${res.appliedCount === 1 ? "" : "s"}`,
        detail: formatFriendlyDate(plan.date, "Today"),
        undo: res.undo,
      };
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                pendingPlan: t.pendingPlan ? { ...t.pendingPlan, status: "applied" } : undefined,
                badges: [...t.badges, appliedBadge],
              }
            : t,
        ),
      );
    } else {
      setTurns((prev) =>
        prev.map((t) => (t.id === turnId && t.pendingPlan ? { ...t, pendingPlan: { ...t.pendingPlan, status: "pending" } } : t)),
      );
      setNotice("Couldn’t apply the day plan — check block times.");
    }
  }

  function handleDismissDayPlan(turnId: string) {
    haptic("light");
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turnId && t.pendingPlan ? { ...t, pendingPlan: { ...t.pendingPlan, status: "dismissed" } } : t,
      ),
    );
  }

  function handleUseCurrentLocationForPrayer() {
    if (locatingPrayer) return;
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setPrayerLocNote("Geolocation unavailable — pick a nearby city above.");
      return;
    }
    setLocatingPrayer(true);
    setPrayerLocNote("");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (!mountedRef.current) return;
        updatePrayerPrefs({
          enabled: true,
          cityLabel: "Current location",
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
        });
        haptic("success");
        setLocatingPrayer(false);
      },
      () => {
        if (!mountedRef.current) return;
        setPrayerLocNote("Location permission denied — pick a city from the list.");
        setLocatingPrayer(false);
      },
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 600_000 },
    );
  }

  async function handleUndoBadge(turnId: string, badgeId: string) {
    const turn = turns.find((t) => t.id === turnId);
    const badge = turn?.badges.find((b) => b.id === badgeId);
    if (!badge?.undo || badge.undone) return;
    const ok = await badge.undo();
    if (!mountedRef.current) return;
    if (ok) {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                badges: t.badges.map((b) => (b.id === badgeId ? { ...b, undone: true } : b)),
              }
            : t,
        ),
      );
    } else {
      setNotice("Couldn’t undo — the page may have changed.");
    }
  }

  async function handleSaveManualMemory() {
    if (savingMemory || !newMemory.trim()) return;
    setSavingMemory(true);
    setNotice("");
    try {
      const res = await saveMemoryDirect(newMemory);
      if (res.ok) setNewMemory("");
      else setNotice("Forget a memory to make room (max 12).");
    } finally {
      if (mountedRef.current) setSavingMemory(false);
    }
  }

  async function handleForgetMemory(mem: Memory) {
    if (savingMemory || !owner) return;
    setSavingMemory(true);
    setNotice("");
    try {
      const res = await forgetMewMemory(owner, mem, () => resolveOptionalClient(owner));
      if (mountedRef.current) {
        setSavedMemories(res.items);
        setMemorySynced(res.synced);
      }
      if (!res.ok) setNotice("Couldn’t update memory. Reopen Mew and retry.");
    } catch {
      setNotice("Couldn’t update memory. Reopen Mew and retry.");
    } finally {
      if (mountedRef.current) setSavingMemory(false);
    }
  }

  // ==========================================================================
  // SIGNED-OUT / OFFLINE QUICK CAPTURE (100% Preserved & Clean)
  // ==========================================================================

  function startSignedOutSpeech(local = false, onAgentText?: (heard: string) => void) {
    if (speech.current || clip.current) return;
    if (!Recognition) return;
    input.current?.blur();
    const prefix = onAgentText ? "" : draft.trim();
    let heard = "";
    const combined = () => [prefix, heard].filter(Boolean).join(" ");
    const fallback = (message: string) => {
      abortAllAudioAndNetwork();
      setNotice(message);
      setMode(onAgentText ? "ready" : "review");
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
        if (onAgentText) setInterim(heard);
        else setDraft(combined());
        if (results[results.length - 1]?.isFinal) setMode("thinking");
      };
      session.onerror = ({ error }) => {
        if (speech.current !== session) return;
        if (error === "network" && !local && !heard && "processLocally" in session) {
          abortAllAudioAndNetwork();
          startSignedOutSpeech(true, onAgentText);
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
          fallback(`Speech service unavailable. ${hint}`);
        }
      };
      session.onend = () => {
        if (speech.current !== session) return;
        speech.current = null;
        if (onAgentText) {
          onAgentText(heard);
          return;
        }
        setDraft(prepareTask(combined()));
        if (!heard) setNotice("No speech heard. Tap the orb to try again.");
        setMode("review");
      };
      session.start();
    } catch {
      fallback("Couldn’t start the microphone. Tap the orb to retry.");
    }
  }

  useEffect(() => {
    if (!signedIn && mode === "review" && resumeRef.current) {
      resumeRef.current = false;
      startSignedOutSpeech();
    }
  }, [mode, signedIn]);

  function openTypeInput() {
    abortAllAudioAndNetwork();
    if (signedIn) {
      setMode("ready");
      flushSync(() => setTypingOpen(true));
      input.current?.focus();
    } else {
      flushSync(() => setMode("review"));
      input.current?.focus();
    }
  }

  function submitDraft() {
    if (signedIn) {
      const msg = draft.trim();
      if (!msg || mode === "thinking") return;
      getPlayer().unlock();
      void executeAgentTurn({ text: msg, originWasVoice: false });
      return;
    }
    const text = prepareTask(draft);
    if (committedRef.current || !text || !review) return;
    committedRef.current = true;
    if (add(text)) dismiss();
    else {
      committedRef.current = false;
      setNotice("The page changed. Copy your draft before closing.");
    }
  }

  function handleOrbClick() {
    if (signedIn) {
      getPlayer().unlock();
      if (mode === "speaking") {
        // Instant zero-latency barge-in!
        getPlayer().stop();
        setMode("ready");
        startSignedInListening();
        return;
      }
      if (mode === "listening") {
        if (smartTurn.current) {
          smartTurn.current.finishNow();
          return;
        }
        if (speech.current) {
          setMode("thinking");
          try {
            speech.current.stop();
          } catch {
            setMode("ready");
          }
        }
        return;
      }
      if (mode === "starting" || mode === "thinking") {
        abortAllAudioAndNetwork();
        setMode("ready");
        return;
      }
      if (canVoice) startSignedInListening();
      else openTypeInput();
      return;
    }

    // Signed-out quick capture orb behavior
    if (mode === "thinking") {
      resumeRef.current = true;
      return;
    }
    if (busy) {
      if (mode === "starting") {
        abortAllAudioAndNetwork();
        setMode("review");
        return;
      }
      setMode("thinking");
      try {
        speech.current?.stop();
      } catch {
        openTypeInput();
      }
    } else if (canVoice) {
      startSignedOutSpeech();
    } else {
      openTypeInput();
    }
  }

  const orbState: OrbState =
    mode === "speaking"
      ? "weaving"
      : mode === "listening"
        ? "listening"
        : mode === "starting"
          ? "connecting"
          : mode === "thinking"
            ? "composing"
            : signedIn
              ? "breathing"
              : "working";

  const showInput = signedIn ? typingOpen : review;
  const showStage = signedIn && (turns.length > 0 || settingsOpen || Boolean(notice));
  const lastTurn = turns[turns.length - 1];
  const isDark = document.documentElement.classList.contains("dark");
  const contextSpark = useMemo(
    () =>
      signedIn && !settingsOpen && turns.length === 0 && mode === "ready" && !notice ? buildMewContextSpark() : null,
    [signedIn, settingsOpen, turns.length, mode, notice, prayerPrefs],
  );
  const todayPrayerSchedule = useMemo(
    () => (prayerPrefs.enabled ? computeDailyPrayerTimes(prayerPrefs) : null),
    [prayerPrefs],
  );

  const statusHeadline =
    mode === "speaking"
      ? "Mew"
      : mode === "thinking"
        ? "Thinking…"
        : mode === "starting"
          ? "Connecting…"
          : mode === "listening"
            ? "Listening…"
            : "Mew";

  const statusSubline =
    mode === "speaking"
      ? "Tap orb to interrupt"
      : mode === "listening"
        ? interim || (signedIn && prefs.handsFree ? "Speak naturally — I’ll reply" : "Tap orb to finish")
        : mode === "thinking"
          ? interim || (signedIn ? "Thinking…" : "Preparing task")
          : mode === "starting"
            ? "Opening microphone…"
            : canVoice
              ? "Tap to speak"
              : "Use keyboard";

  return (
    <dialog
      ref={dialog}
      aria-label={signedIn ? "Mew" : "Mew quick capture"}
      className="mew-capture"
      data-signed-in={signedIn ? "true" : "false"}
      data-mode={mode}
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          dismiss();
          return;
        }
        if (
          signedIn &&
          e.code === "Space" &&
          document.activeElement?.tagName !== "INPUT" &&
          document.activeElement?.tagName !== "TEXTAREA" &&
          document.activeElement?.tagName !== "BUTTON"
        ) {
          e.preventDefault();
          handleOrbClick();
        }
      }}
      onClick={(e) => {
        if (e.target === dialog.current && !draft && turns.length === 0 && !settingsOpen) {
          dismiss();
        }
      }}
    >
      {/* Floating Glass Conversation & Controls Stage — rises seamlessly above the iconic pill */}
      {showStage && (
        <section className="mew-stage" aria-label="Mew conversation">
          <div className="mew-stage-bar">
            <div className="mew-stage-id">
              <Suspense fallback={<BatcatStaticSvg size={18} />}>
                {reduced ? <BatcatStaticSvg size={18} /> : <LiveCat size={18} />}
              </Suspense>
              <span>{settingsOpen ? "Mew settings" : "Mew"}</span>
              {!settingsOpen && prefs.voice && (
                <span className="mew-voice-chip">
                  {lastTurn?.speechProvider === "fish-audio"
                    ? "Fish Audio"
                    : lastTurn?.speechProvider === "gemini-tts"
                      ? "Voice"
                      : "Voice on"}
                </span>
              )}
            </div>
            <div className="mew-stage-actions">
              {!settingsOpen && (
                <button
                  type="button"
                  className="mew-icon-sm"
                  aria-label={prefs.voice ? "Mute Mew voice" : "Unmute Mew voice"}
                  title={prefs.voice ? "Mute voice" : "Speak replies"}
                  onClick={() => {
                    if (prefs.voice && mode === "speaking") {
                      getPlayer().stop();
                      setMode("ready");
                    }
                    updatePref("voice", !prefs.voice);
                  }}
                >
                  {prefs.voice ? <SpeakerHighIcon size={16} /> : <SpeakerSlashIcon size={16} />}
                </button>
              )}
              {!settingsOpen && turns.length > 0 && (
                <button
                  type="button"
                  className="mew-icon-sm"
                  aria-label="Clear conversation"
                  title="New conversation"
                  onClick={() => {
                    abortAllAudioAndNetwork();
                    awaiting.current = [];
                    recentRef.current = [];
                    if (owner) clearTodayMewSession(owner);
                    setTurns([]);
                    setNotice("");
                    setMode("ready");
                  }}
                >
                  <TrashIcon size={15} />
                </button>
              )}
              {settingsOpen && (
                <button type="button" className="mew-text-btn" onClick={() => setSettingsOpen(false)}>
                  Done
                </button>
              )}
            </div>
          </div>

          {settingsOpen ? (
            <div className="mew-settings">
              <label className="mew-toggle">
                <div>
                  <strong>Natural voice</strong>
                  <small>Mew speaks replies aloud</small>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.voice}
                  onChange={(e) => {
                    if (!e.target.checked && mode === "speaking") {
                      getPlayer().stop();
                      setMode("ready");
                    }
                    updatePref("voice", e.target.checked);
                  }}
                />
              </label>
              <label className="mew-toggle">
                <div>
                  <strong>Hands-free conversation</strong>
                  <small>Auto-listen after Mew finishes speaking</small>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.handsFree}
                  onChange={(e) => updatePref("handsFree", e.target.checked)}
                />
              </label>
              <label className="mew-toggle">
                <div>
                  <strong>Share task context</strong>
                  <small>Today’s tasks, schedule, categories & goals</small>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.share}
                  onChange={(e) => {
                    awaiting.current = [];
                    recentRef.current = [];
                    updatePref("share", e.target.checked);
                  }}
                />
              </label>
              <label className="mew-toggle">
                <div>
                  <strong>Search my pages</strong>
                  <small>Local BM25 note snippets (ignores Trash)</small>
                </div>
                <input
                  type="checkbox"
                  checked={prefs.search}
                  onChange={(e) => {
                    awaiting.current = [];
                    recentRef.current = [];
                    updatePref("search", e.target.checked);
                  }}
                />
              </label>

              <label className="mew-toggle">
                <div>
                  <strong>Prayer-time anchors</strong>
                  <small>Offline local timetable for salah-aware planning</small>
                </div>
                <input
                  type="checkbox"
                  checked={prayerPrefs.enabled}
                  onChange={(e) => {
                    haptic("light");
                    updatePrayerPrefs({ enabled: e.target.checked });
                    setPrayerLocNote("");
                  }}
                />
              </label>

              {prayerPrefs.enabled && (
                <div className="mew-prayer-panel">
                  <div className="mew-prayer-row">
                    <select
                      aria-label="Prayer city"
                      className="mew-prayer-select"
                      value={
                        PRAYER_CITY_PRESETS.some((c) => c.label === prayerPrefs.cityLabel)
                          ? prayerPrefs.cityLabel
                          : "__custom__"
                      }
                      onChange={(e) => {
                        const preset = PRAYER_CITY_PRESETS.find((c) => c.label === e.target.value);
                        if (preset) {
                          updatePrayerPrefs({
                            cityLabel: preset.label,
                            latitude: preset.latitude,
                            longitude: preset.longitude,
                            method: preset.defaultMethod,
                          });
                          setPrayerLocNote("");
                        }
                      }}
                    >
                      {!PRAYER_CITY_PRESETS.some((c) => c.label === prayerPrefs.cityLabel) && (
                        <option value="__custom__">{prayerPrefs.cityLabel}</option>
                      )}
                      {PRAYER_CITY_PRESETS.map((city) => (
                        <option key={city.label} value={city.label}>
                          {city.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="mew-prayer-loc-btn"
                      disabled={locatingPrayer}
                      onClick={handleUseCurrentLocationForPrayer}
                      title="Detect coordinates locally"
                    >
                      <MapPinIcon size={13} weight="bold" />
                      {locatingPrayer ? "…" : "Locate"}
                    </button>
                  </div>

                  <div className="mew-prayer-row">
                    <select
                      aria-label="Calculation method"
                      className="mew-prayer-select"
                      value={prayerPrefs.method}
                      onChange={(e) => updatePrayerPrefs({ method: e.target.value as PrayerCalcMethod })}
                    >
                      <option value="ISNA">ISNA (North America)</option>
                      <option value="MWL">MWL (Global)</option>
                      <option value="Egyptian">Egyptian</option>
                      <option value="UmmAlQura">Umm al-Qura</option>
                      <option value="Karachi">Karachi</option>
                    </select>
                    <select
                      aria-label="Asr juristic school"
                      className="mew-prayer-select mew-prayer-select--sm"
                      value={prayerPrefs.asrSchool}
                      onChange={(e) => updatePrayerPrefs({ asrSchool: e.target.value as AsrSchool })}
                    >
                      <option value="Standard">Standard Asr</option>
                      <option value="Hanafi">Hanafi Asr</option>
                    </select>
                  </div>

                  <label className="mew-prayer-protect">
                    <span>Protect 15m prayer windows in schedule</span>
                    <input
                      type="checkbox"
                      checked={prayerPrefs.protectWindows}
                      onChange={(e) => updatePrayerPrefs({ protectWindows: e.target.checked })}
                    />
                  </label>

                  {prayerLocNote && <p className="mew-prayer-note">{prayerLocNote}</p>}

                  {todayPrayerSchedule && (
                    <section className="mew-prayer-times" aria-label="Today's calculated prayer times">
                      <span>
                        <b>Fajr</b> {formatPrayerClock12h(todayPrayerSchedule.fajr)}
                      </span>
                      <span>
                        <b>Dhuhr</b> {formatPrayerClock12h(todayPrayerSchedule.dhuhr)}
                      </span>
                      <span>
                        <b>Asr</b> {formatPrayerClock12h(todayPrayerSchedule.asr)}
                      </span>
                      <span>
                        <b>Maghrib</b> {formatPrayerClock12h(todayPrayerSchedule.maghrib)}
                      </span>
                      <span>
                        <b>Isha</b> {formatPrayerClock12h(todayPrayerSchedule.isha)}
                      </span>
                    </section>
                  )}
                </div>
              )}

              <div className="mew-memory-block">
                <div className="mew-memory-head">
                  <strong>Memory folders</strong>
                  <small>
                    {savedMemories.length} / 12
                    {memorySynced === true ? " · Synced" : memorySynced === false ? " · On device" : ""}
                  </small>
                </div>
                {savedMemories.length === 0 && (
                  <p className="mew-memory-empty">
                    Tell Mew to remember your routines, goals, or coaching preferences — it carries them across
                    sessions.
                  </p>
                )}
                {MEMORY_BUCKETS.map((bucket) => {
                  const items = savedMemories.map(parseMemoryNote).filter((m) => m.bucket === bucket);
                  if (!items.length) return null;
                  return (
                    <div className="mew-memory-group" key={bucket}>
                      <div className="mew-memory-folder-label">{MEMORY_BUCKET_LABELS[bucket]}</div>
                      {items.map((m) => (
                        <div className="mew-memory-row" key={m.slot}>
                          <span>{m.text}</span>
                          <button
                            type="button"
                            className="mew-text-btn"
                            disabled={savingMemory}
                            onClick={() => void handleForgetMemory(m)}
                          >
                            Forget
                          </button>
                        </div>
                      ))}
                    </div>
                  );
                })}
                <form
                  className="mew-memory-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSaveManualMemory();
                  }}
                >
                  <input
                    aria-label="New memory"
                    placeholder="Add a preference (e.g. keep briefings short)"
                    maxLength={200}
                    value={newMemory}
                    onChange={(e) => setNewMemory(e.target.value)}
                  />
                  <button type="submit" className="mew-save-btn" disabled={!newMemory.trim() || savingMemory}>
                    Save memory
                  </button>
                </form>
              </div>
            </div>
          ) : (
            <>
              {turns.length > 0 && (
                <div className="mew-feed" ref={feedRef}>
                  {turns.map((turn) => (
                    <div className="mew-turn" key={turn.id}>
                      <div className="mew-user-msg">{turn.userText}</div>
                      <div className="mew-reply-row">
                        <p className="mew-reply-text" aria-live="polite">
                          {turn.reply}
                        </p>
                        <button
                          type="button"
                          className="mew-replay-btn"
                          aria-label={
                            activeReplayId === turn.id && mode === "speaking" ? "Stop speaking" : "Read aloud"
                          }
                          title={activeReplayId === turn.id && mode === "speaking" ? "Stop" : "Replay voice"}
                          onClick={() => void replayTurn(turn)}
                        >
                          {activeReplayId === turn.id && mode === "speaking" ? (
                            <StopIcon size={13} weight="fill" />
                          ) : (
                            <SpeakerHighIcon size={14} />
                          )}
                        </button>
                      </div>

                      {turn.pendingPlan &&
                        (turn.pendingPlan.status === "pending" || turn.pendingPlan.status === "applying") && (() => {
                          const plan = turn.pendingPlan;
                          const prayerSched = prayerPrefs.enabled
                            ? computeDailyPrayerTimes(prayerPrefs, plan.date)
                            : null;
                          const toMin = (hhmm: string) => {
                            const [h, m] = hhmm.split(":").map(Number);
                            return h * 60 + m;
                          };
                          type PlanRow =
                            | { kind: "block"; sort: number; key: string; block: MewPlannedBlock }
                            | { kind: "prayer"; sort: number; key: string; name: string; time: string };
                          const rows: PlanRow[] = plan.blocks.map((block) => ({
                            kind: "block",
                            sort: toMin(block.start),
                            key: `b-${block.start}-${block.end}-${block.title}`,
                            block,
                          }));
                          if (prayerSched && plan.blocks.length > 0) {
                            const firstMin = Math.min(...plan.blocks.map((b) => toMin(b.start)));
                            const lastMin = Math.max(...plan.blocks.map((b) => toMin(b.end)));
                            const prayers: Array<{ name: string; time: string; min: number }> = [
                              { name: "Fajr", time: prayerSched.fajr, min: prayerSched.minutes.fajr },
                              { name: "Dhuhr", time: prayerSched.dhuhr, min: prayerSched.minutes.dhuhr },
                              { name: "Asr", time: prayerSched.asr, min: prayerSched.minutes.asr },
                              { name: "Maghrib", time: prayerSched.maghrib, min: prayerSched.minutes.maghrib },
                              { name: "Isha", time: prayerSched.isha, min: prayerSched.minutes.isha },
                            ];
                            for (const p of prayers) {
                              if (p.min >= firstMin - 30 && p.min <= lastMin + 30) {
                                rows.push({
                                  kind: "prayer",
                                  sort: p.min - 0.5,
                                  key: `p-${p.name}-${p.time}`,
                                  name: p.name,
                                  time: p.time,
                                });
                              }
                            }
                          }
                          rows.sort((a, b) => a.sort - b.sort);

                          return (
                            <section className="mew-plan-card" aria-label="Proposed day plan">
                              <div className="mew-plan-head">
                                <CalendarBlankIcon size={14} weight="bold" />
                                <span>
                                  Day plan · {formatFriendlyDate(plan.date, "Today")}
                                </span>
                              </div>
                              <ul className="mew-plan-list">
                                {rows.map((row) =>
                                  row.kind === "prayer" ? (
                                    <li key={row.key} className="mew-plan-prayer">
                                      <span>{row.name}</span>
                                      <small>{formatPrayerClock12h(row.time)}</small>
                                    </li>
                                  ) : (
                                    <li key={row.key} className="mew-plan-item">
                                      <span className="mew-plan-time">
                                        {formatClockRange(row.block.start, row.block.end)}
                                      </span>
                                      <span className="mew-plan-title">{row.block.title}</span>
                                    </li>
                                  ),
                                )}
                              </ul>
                              {!prayerPrefs.enabled && (
                                <button
                                  type="button"
                                  className="mew-plan-prayer-hint"
                                  onClick={() => {
                                    haptic("light");
                                    setSettingsOpen(true);
                                  }}
                                >
                                  Turn on Prayer-time anchors in settings for automatic salah breaks →
                                </button>
                              )}
                              <div className="mew-plan-actions">
                                <button
                                  type="button"
                                  className="mew-save-btn mew-plan-apply"
                                  disabled={plan.status === "applying"}
                                  onClick={() => void handleApplyDayPlan(turn.id)}
                                >
                                  {plan.status === "applying"
                                    ? "Applying…"
                                    : `Apply plan (${plan.blocks.length})`}
                                </button>
                                <button
                                  type="button"
                                  className="mew-text-btn"
                                  disabled={plan.status === "applying"}
                                  onClick={() => handleDismissDayPlan(turn.id)}
                                >
                                  Dismiss
                                </button>
                              </div>
                            </section>
                          );
                        })()}

                      {turn.badges.length > 0 && (
                        <div className="mew-badges">
                          {turn.badges.map((badge) => (
                            <div
                              key={badge.id}
                              className={`mew-badge mew-badge--${badge.kind}`}
                              data-undone={badge.undone ? "true" : "false"}
                            >
                              <span className="mew-badge-icon" aria-hidden="true">
                                {badge.kind === "opened" ? (
                                  <ArrowSquareOutIcon size={14} weight="bold" />
                                ) : badge.kind === "memory" ? (
                                  <SparkleIcon size={14} weight="fill" />
                                ) : (
                                  <CheckIcon size={14} weight="bold" />
                                )}
                              </span>
                              <div className="mew-badge-copy">
                                <span>{badge.undone ? "Undone" : badge.label}</span>
                                {badge.detail && !badge.undone && <small>{badge.detail}</small>}
                              </div>
                              {badge.undo && !badge.undone && (
                                <button
                                  type="button"
                                  className="mew-undo-btn"
                                  onClick={() => void handleUndoBadge(turn.id, badge.id)}
                                >
                                  <ArrowCounterClockwiseIcon size={13} />
                                  Undo
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}

                      {turn.sources.length > 0 && (
                        <details className="mew-sources">
                          <summary>Sources · {turn.sources.length}</summary>
                          {turn.sources.map((r) => (
                            <p key={r.ref}>
                              <strong>
                                [{r.ref}] {r.source} · line {r.line}
                              </strong>
                              <br />
                              {r.snippet}
                            </p>
                          ))}
                        </details>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {notice && (
                <div className="mew-stage-alert" role="alert">
                  <span>{notice}</span>
                  {fallbackTaskText && (
                    <button
                      type="button"
                      className="mew-text-btn"
                      onClick={() => {
                        const task = prepareTask(fallbackTaskText);
                        if (task && add(task)) {
                          setFallbackTaskText("");
                          setDraft("");
                          setNotice("");
                        }
                      }}
                    >
                      Add as task
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* QUIET CONTEXT SPARK — One subtle situational whisper above the fresh pill */}
      {contextSpark && !showStage && (
        <button
          type="button"
          className={`mew-spark mew-spark--${contextSpark.accent}`}
          onClick={() => {
            haptic("light");
            getPlayer().unlock();
            void executeAgentTurn({ text: contextSpark.prompt, originWasVoice: false });
          }}
        >
          <SparkleIcon size={13} weight="fill" aria-hidden="true" />
          <span>{contextSpark.text}</span>
        </button>
      )}

      {/* THE ICONIC MEW PILL — Always present, reactive, voice-first */}
      <div className="mew-pill" data-state={mode}>
        <button
          ref={orbWrapRef}
          type="button"
          className="mew-orb"
          data-live={mode === "listening" || mode === "speaking" ? "true" : "false"}
          aria-label={
            signedIn
              ? mode === "speaking"
                ? "Interrupt Mew and speak"
                : mode === "listening"
                  ? "Finish speaking"
                  : mode === "thinking" || mode === "starting"
                    ? "Cancel"
                    : canVoice
                      ? "Start listening"
                      : "Type to Mew"
              : mode === "thinking"
                ? "Continue listening"
                : busy
                  ? "Stop listening"
                  : canVoice
                    ? review && draft
                      ? "Continue listening"
                      : "Start listening"
                    : "Type a task"
          }
          onClick={handleOrbClick}
        >
          <span className="mew-orb-halo" aria-hidden="true" />
          <ThinkingOrb
            size={64}
            state={orbState}
            theme={isDark ? "dark" : "light"}
            color={mode === "speaking" ? (isDark ? "#83d5b6" : "#176b54") : undefined}
            paused={reduced}
            aria-hidden="true"
          />
          {mode === "listening" && <StopIcon weight="fill" size={12} className="mew-stop" />}
        </button>

        <div className="mew-copy">
          {!showInput && (
            <div role="status" aria-live="polite" className="mew-status-line">
              {!showStage && (mode === "listening" || mode === "thinking") && (
                <Suspense fallback={<BatcatStaticSvg size={20} />}>
                  {reduced ? <BatcatStaticSvg size={20} /> : <LiveCat size={20} />}
                </Suspense>
              )}
              <strong>{statusHeadline}</strong>
              {mode === "speaking" && (
                <span className="mew-eq" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              )}
            </div>
          )}

          {review && !signedIn && (
            <div role="status" aria-live="polite">
              <small title={destination}>Add to {destination}</small>
            </div>
          )}

          <input
            hidden={!showInput}
            aria-label={signedIn ? "Ask Mew" : "Task text"}
            ref={input}
            value={draft}
            maxLength={2000}
            placeholder={signedIn ? "Ask Mew…" : "What needs doing?"}
            onChange={(e) => {
              setNotice("");
              setDraft(e.target.value);
            }}
            autoComplete="off"
            enterKeyHint={signedIn ? "send" : "done"}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submitDraft();
              }
            }}
          />

          {!showInput &&
            (mode === "ready" ? (
              <button
                type="button"
                className="mew-speak"
                onClick={
                  canVoice
                    ? () => {
                        if (signedIn) startSignedInListening();
                        else startSignedOutSpeech();
                      }
                    : openTypeInput
                }
              >
                {canVoice ? "Tap to speak" : "Use keyboard"}
              </button>
            ) : (
              <small className="mew-sub">{statusSubline}</small>
            ))}
        </div>

        {showInput ? (
          <button
            type="button"
            className="mew-submit"
            aria-label={signedIn ? "Send to Mew" : "Add task"}
            disabled={!draft.trim() || mode === "thinking"}
            onClick={submitDraft}
          >
            <ArrowUpIcon size={19} weight="bold" />
          </button>
        ) : (
          <button
            type="button"
            aria-label={signedIn ? "Type to Mew" : "Type a task instead"}
            title={signedIn ? "Type to Mew" : "Type a task instead"}
            onClick={openTypeInput}
          >
            <KeyboardIcon size={20} />
          </button>
        )}

        {signedIn && (
          <button
            type="button"
            className="mew-settings-btn"
            aria-label="Mew settings"
            aria-expanded={settingsOpen}
            title="Voice, context & memory"
            data-active={settingsOpen ? "true" : "false"}
            onClick={() => setSettingsOpen((v) => !v)}
          >
            <SlidersHorizontalIcon size={19} />
            {(prefs.search || prayerPrefs.enabled) && <span className="mew-dot" aria-hidden="true" />}
          </button>
        )}

        <button type="button" aria-label="Close Mew" onClick={dismiss}>
          <XIcon size={17} />
        </button>

        {/* Signed-out error notice bubble */}
        {!signedIn && notice && (
          <div className="mew-notice">
            <div role="alert">{notice}</div>
          </div>
        )}
      </div>
    </dialog>
  );
}
