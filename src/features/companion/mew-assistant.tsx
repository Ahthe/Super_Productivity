import { lazy, Suspense } from "react";
import { BatcatStaticSvg } from "./batcat-static";
import { useEffect, useRef, useState } from "react";
import { getDefaultStore } from "jotai";
import { XIcon, ArrowUpIcon, StopIcon, SpeakerHighIcon } from "@phosphor-icons/react";
import ThinkingOrb from "../../components/ui/thinking-orbs";
import { activeDocumentIndexAtom, documentsAtom } from "../../utils/atoms/multi-document";
import { getSupabaseClient } from "../sync/supabase";
import { accountIdFromScope, scope } from "../sync/scope";
import { dateKey } from "../pages/navigation";
import { goalsAtom } from "../goals/model";
import { recordClip } from "./flash-dictation";
import { addProposals, contextForMew, taskLine, type Answer } from "./mew-context";
import { retrieve } from "./retrieve";
import { usePrefersReducedMotion } from "../../utils/hooks/use-cursor-motion";

const LiveCat = lazy(() => import("./batcat-live-svg").catch(() => ({ default: BatcatStaticSvg })));
type Memory = { revision: string; slot: number; note: string };
const owner = accountIdFromScope(scope);
const store = getDefaultStore();
function active() {
  return store.get(documentsAtom)[store.get(activeDocumentIndexAtom)];
}
async function clientForUser() {
  const client = getSupabaseClient();
  if (!owner || !client || (await client.auth.getSession()).data.session?.user.id !== owner) throw Error();
  return client;
}
async function memories() {
  const client = await clientForUser();
  const { data, error } = await client
    .from("sp_mew_memory")
    .select("slot,note,revision")
    .eq("owner_id", owner)
    .order("slot");
  if (error) throw Error();
  return data as Memory[];
}

export function MewAssistant({
  add,
  dismiss,
  destination,
  initial,
  back,
}: {
  add: (s: string) => boolean;
  dismiss: () => void;
  destination: string;
  initial: string;
  back: () => void;
}) {
  const [question, setQuestion] = useState(initial);
  const [answer, setAnswer] = useState<Answer & { keys: string[] }>();
  const [refs, setRefs] = useState<ReturnType<typeof retrieve>>([]);
  const [saved, setSaved] = useState<Memory[]>([]);
  const [memory, setMemory] = useState("");
  const [manage, setManage] = useState(false);
  const [share, setShare] = useState(false);
  const [search, setSearch] = useState(false);
  const [voice, setVoice] = useState(false);
  const [status, setStatus] = useState<"ready" | "starting" | "listening" | "thinking">("ready");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const clip = useRef<ReturnType<typeof recordClip> | null>(null);
  const request = useRef<AbortController | null>(null);
  const current = useRef(active()?.id);
  const reduced = usePrefersReducedMotion();
  const busy = status !== "ready";
  const last = useRef<{ question: string; reply: string }[]>([]);
  const committed = useRef(false);
  const canSpeak = "speechSynthesis" in window;
  const canRecord = !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";
  const reply = [answer?.reply, answer?.clarification].filter((x, i, a) => x && a.indexOf(x) === i).join(" ");
  const data = store.get(goalsAtom);
  const aliases = [...data.categories, ...data.goals.filter((g) => !g.archived)].map((x) => x.alias);
  const body = useRef<HTMLDivElement>(null);
  const lines = (answer?.tasks ?? []).map((t) => ({ line: taskLine(t, aliases), date: t.date }));
  function silence() {
    if (canSpeak) window.speechSynthesis.cancel();
    setSpeaking(false);
  }
  function speak(text: string) {
    silence();
    if (!canSpeak || !text) return;
    const u = new SpeechSynthesisUtterance(text.replace(/\[\d+\]/g, ""));
    u.lang = navigator.language;
    u.onend = () => setSpeaking(false);
    u.onerror = () => setSpeaking(false);
    setSpeaking(true);
    window.speechSynthesis.speak(u);
  }
  function cancel() {
    request.current?.abort();
    request.current = null;
    clip.current?.abort();
    clip.current = null;
    silence();
    setStatus("ready");
  }
  useEffect(() => {
    let mounted = true;
    memories()
      .then((rows) => {
        if (mounted) setSaved(rows);
      })
      .catch(() => {
        if (mounted) setNotice("Memory unavailable. Check your sign-in.");
      });
    const hide = () => {
      if (document.hidden) cancel();
    };
    document.addEventListener("visibilitychange", hide);
    return () => {
      mounted = false;
      cancel();
      document.removeEventListener("visibilitychange", hide);
    };
  }, []);
  useEffect(() => {
    if (status === "ready") return;
    const t = setTimeout(
      () => {
        cancel();
        setNotice("Mew timed out. Please try again.");
      },
      status === "starting" ? 12000 : 35000,
    );
    return () => clearTimeout(t);
  }, [status]);
  function clearTurn() {
    last.current = [];
    setAnswer(undefined);
    setRefs([]);
    silence();
  }
  async function remember(remove?: Memory) {
    if (saving) return;
    setSaving(true);
    setNotice("");
    try {
      const client = await clientForUser();
      const slot = Array.from({ length: 12 }, (_, i) => i + 1).find((i) => !saved.some((m) => m.slot === i));
      if (!remove && !slot) {
        setNotice("Forget a memory to make room.");
        return;
      }
      const table = client.from("sp_mew_memory");
      const { error } = remove
        ? await table.delete().eq("owner_id", owner).eq("slot", remove.slot).eq("revision", remove.revision)
        : await table.insert({ owner_id: owner, slot, note: memory.trim() });
      if (error) throw error;
      setSaved(await memories());
      setMemory("");
      clearTurn();
    } catch {
      setNotice("Couldn’t update memory. Reopen Mew and retry.");
    } finally {
      setSaving(false);
    }
  }
  async function ask(text: string) {
    if (!text.trim() || request.current) return;
    if (text.length > 2000) {
      setQuestion(text);
      setStatus("ready");
      setNotice("Shorten your request to 2,000 characters.");
      return;
    }
    silence();
    setNotice("");
    setStatus("thinking");
    setQuestion(text);
    const controller = new AbortController();
    request.current = controller;
    const signal = controller.signal;
    try {
      const client = await clientForUser();
      const notes = await memories();
      if (signal.aborted) return;
      if (JSON.stringify(notes) !== JSON.stringify(saved)) last.current = [];
      setSaved(notes);
      const sources = search ? retrieve(store.get(documentsAtom), text) : [];
      const assistant = { ...contextForMew(share), sources, memories: notes.map((m) => m.note), recent: last.current };
      const { data, error } = await client.functions.invoke<Answer>("mew-capture", {
        signal,
        body: {
          assistant,
          text,
          locale: navigator.language,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          localDate: dateKey(new Date()),
        },
      });
      if (signal.aborted) return;
      if (error || !data || !Array.isArray(data.tasks) || !data.transcript) throw error;
      const message =
        data.reply || data.clarification || (data.tasks.length ? "Review before adding." : "Could you rephrase that?");
      last.current = [...last.current, { question: text.slice(0, 450), reply: message.slice(0, 300) }].slice(-3);
      body.current?.scrollTo(0, 0);
      setRefs(sources);
      setAnswer({ ...data, keys: data.tasks.map(() => crypto.randomUUID()), reply: message });
      setQuestion("");
      committed.current = false;
      if (voice) speak(message);
    } catch (e) {
      if (!signal.aborted)
        setNotice(
          (e as { context?: Response })?.context?.status === 429
            ? "Mew has reached its limit. Try later."
            : "Mew couldn’t connect. Check sign-in and retry. Your question is still here.",
        );
    } finally {
      if (!signal.aborted) {
        request.current = null;
        setStatus("ready");
      }
    }
  }
  function record() {
    if (status === "listening") {
      clip.current?.stop();
      return;
    }
    if (busy || !canRecord) return;
    silence();
    setNotice("");
    setStatus("starting");
    clip.current = recordClip({
      started: () => setStatus("listening"),
      thinking: () => setStatus("thinking"),
      done: (text) => {
        clip.current = null;
        if (text) void ask([question.trim(), text].filter(Boolean).join(" "));
        else {
          setNotice("No speech detected. Try again.");
          setStatus("ready");
        }
      },
      error: (message) => {
        clip.current = null;
        setStatus("ready");
        setNotice(message);
      },
    });
  }
  function confirm() {
    if (
      busy ||
      committed.current ||
      !current.current ||
      current.current !== active()?.id ||
      lines.some((t) => !t.line)
    ) {
      setNotice("Check the page, category and time range before adding.");
      return;
    }
    committed.current = true;
    const ok = addProposals(
      lines.map((t) => ({ date: t.date, line: t.line! })),
      current.current,
      add,
    );
    if (ok) dismiss();
    else {
      committed.current = false;
      setNotice("Can’t add to this page. Check dates, Trash and open code fences.");
    }
  }
  return (
    <section className="mew-assist" aria-label="Ask Mew">
      <header>
        <button
          type="button"
          onClick={() => {
            if (manage) setManage(false);
            else back();
          }}
        >
          {manage ? "Back" : "Quick capture"}
        </button>
        <strong>
          {manage ? (
            "Memory"
          ) : (
            <>
              <Suspense fallback={<BatcatStaticSvg size={26} />}>
                {reduced ? <BatcatStaticSvg size={26} /> : <LiveCat size={26} />}
              </Suspense>
              Mew
            </>
          )}
        </strong>
        <button type="button" aria-label="Close Mew" onClick={dismiss}>
          <XIcon size={18} />
        </button>
      </header>
      <div className="mew-body" ref={body}>
        {manage ? (
          <>
            <p>Saved for this account and shared with Gemini when you ask Mew. Keep private details out.</p>
            {saved.map((m) => (
              <div className="mew-row" key={m.slot}>
                <span>{m.note}</span>
                <button type="button" disabled={saving} onClick={() => remember(m)}>
                  Forget
                </button>
              </div>
            ))}
            <input
              aria-label="New memory"
              placeholder="Keep briefings short"
              maxLength={200}
              value={memory}
              onChange={(e) => setMemory(e.target.value)}
            />
            <button type="button" className="mew-action" disabled={!memory.trim() || saving} onClick={() => remember()}>
              Save memory
            </button>
          </>
        ) : (
          <>
            {!answer && <p>Ask about your day, plan a task or talk something through.</p>}
            {answer && (
              <>
                <small>{answer.transcript}</small>
                <p aria-live="polite">{reply}</p>
                {canSpeak && (
                  <button type="button" onClick={() => (speaking ? silence() : speak(reply))}>
                    <SpeakerHighIcon size={17} />
                    {speaking ? "Stop reading" : "Read aloud"}
                  </button>
                )}
                {refs.length > 0 && (
                  <details>
                    <summary>Sources · {refs.length}</summary>
                    {refs.map((r) => (
                      <p key={r.ref}>
                        [{r.ref}] {r.source} · line {r.line}
                        <br />
                        {r.snippet}
                      </p>
                    ))}
                  </details>
                )}
                {answer.memory && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setMemory(answer.memory!);
                      setManage(true);
                    }}
                  >
                    Review suggested memory
                  </button>
                )}
                {lines.map((t, i) => {
                  const item = answer.tasks[i];
                  return (
                    <div className="mew-task" key={answer.keys[i]}>
                      <small>
                        {t.date || destination}
                        {item.alias ? " · " + item.alias : ""}
                      </small>
                      {item.title}
                      {item.start && (
                        <span>
                          {" "}
                          · {item.start}–{item.end || "?"}
                        </span>
                      )}
                      {!t.line && <small>Check the category or time before adding.</small>}
                    </div>
                  );
                })}
                {lines.length > 0 && !answer.clarification && (
                  <button
                    type="button"
                    className="mew-action"
                    disabled={busy || lines.some((t) => !t.line)}
                    onClick={confirm}
                  >
                    Add {lines.length === 1 ? "task" : lines.length + " tasks"}
                  </button>
                )}
              </>
            )}
            <div className="mew-options">
              <label>
                <input
                  type="checkbox"
                  checked={share}
                  disabled={busy}
                  onChange={(e) => {
                    clearTurn();
                    setShare(e.target.checked);
                  }}
                />
                Share task context
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={search}
                  disabled={busy}
                  onChange={(e) => {
                    clearTurn();
                    setSearch(e.target.checked);
                  }}
                />
                Search my pages
              </label>
              {canSpeak && (
                <label>
                  <input
                    type="checkbox"
                    checked={voice}
                    onChange={(e) => {
                      silence();
                      setVoice(e.target.checked);
                    }}
                  />
                  Speak replies
                </label>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  silence();
                  setManage(true);
                }}
              >
                Memory · {saved.length}
              </button>
            </div>
            <small>
              Gemini receives your request, saved memories{share ? ", task details and goals" : ""}
              {search ? ", up to four matching excerpts" : ""}. Voice clips stop at 30s.
            </small>
          </>
        )}
        {notice && <p role="alert">{notice}</p>}
      </div>
      {!manage && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) void ask(question);
          }}
        >
          {canRecord && (
            <button
              type="button"
              aria-label={status === "listening" ? "Finish recording" : "Record with Gemini"}
              disabled={busy && status !== "listening"}
              onClick={record}
            >
              {status === "listening" ? (
                <StopIcon size={19} weight="fill" />
              ) : (
                <ThinkingOrb size={64} state={busy ? "composing" : "working"} paused={reduced} />
              )}
            </button>
          )}
          {busy ? (
            <span role="status">
              {status === "thinking" ? "Thinking…" : status === "starting" ? "Starting…" : "Listening…"}
            </span>
          ) : (
            <input
              aria-label="Ask Mew"
              placeholder="Ask Mew…"
              maxLength={2000}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
            />
          )}
          {busy ? (
            <button type="button" onClick={cancel}>
              Cancel
            </button>
          ) : (
            <button aria-label="Send to Mew" type="submit" disabled={!question.trim()}>
              <ArrowUpIcon size={19} />
            </button>
          )}
        </form>
      )}
    </section>
  );
}
