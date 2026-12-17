import {
  BORED_AFTER_MS,
  DROWSY_AFTER_MS,
  IDLE_LOOK_TARGETS,
  LID_STAGGER_MS,
  POLICY,
  R_FAR,
  R_NEAR,
  SACCADE_MS,
  TASK_REACTION_COOLDOWN_MS,
  TICK_MS,
  TOUCH_GLANCE_MS,
  TYPING_CALM_MS,
  type CompanionMode,
  type Side,
} from "./config";
import { getFocusController } from "../focus/timer-engine";
import { clamp, gazeFromClientPoint, rand } from "./geometry";
import { createGestureScheduler, type BatCatRig } from "./rig";

export function startCompanionMind(
  el: SVGSVGElement,
  rig: BatCatRig,
  onModeChange: (mode: CompanionMode) => void,
): () => void {
  const scheduler = createGestureScheduler();
  const isCoarsePointer = typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: coarse)").matches);

  let mode: CompanionMode = "idle";
  let rect: DOMRect | null = null;
  let pointerPresent = false;
  let lastPointerX = 0;
  let lastPointerY = 0;
  let lastActiveAt = Date.now();
  let lastTypedAt = 0;
  let lastTouchAt = 0;
  let lastTaskReactionAt = 0;
  let focusRunning = getFocusController().getSnapshot().session?.status === "running";
  let focusCompleteUntil = 0;
  let nextBlinkAt = Date.now() + rand(2200, 4800);
  let nextLookAt = Date.now() + (isCoarsePointer ? rand(3200, 6200) : rand(6000, 12000));
  let lookIndex = -1;
  let onScreen = true;
  let tabVisible = document.visibilityState === "visible";
  let timer: number | null = null;

  const setMode = (next: CompanionMode) => {
    if (mode === next) return;
    mode = next;
    onModeChange(next);
    const p = POLICY[next];
    scheduler.run("pose", (ctx) => {
      const ease: [number, number, number, number] = [0.22, 1, 0.36, 1];
      ctx.anim(rig.earLY, p.earY, { duration: 0.34, ease });
      ctx.anim(rig.earRY, p.earY, { duration: 0.34, ease });
      ctx.anim(rig.earSpreadL, p.earSpread, { duration: 0.34, ease });
      ctx.anim(rig.earSpreadR, p.earSpread, { duration: 0.34, ease });
      ctx.anim(rig.poseLidRy, p.lidRy, { duration: 0.34, ease });
      ctx.anim(rig.lidCy, p.lidCy, { duration: 0.34, ease });
      ctx.anim(rig.eyeRx, p.eyeRx, { duration: 0.34, ease });
      ctx.anim(rig.flatTop, p.flatTop, { duration: 0.34, ease });
      ctx.anim(rig.slant, p.slant, { duration: 0.34, ease });
    });
  };

  const lookAt = (gx: number, gy: number, durationMs = SACCADE_MS) => {
    scheduler.run("gaze", (ctx) => {
      const ease: [number, number, number, number] = [0.22, 1, 0.36, 1];
      ctx.anim(rig.gazeX, gx, { duration: durationMs / 1000, ease });
      ctx.anim(rig.gazeY, gy, { duration: durationMs / 1000, ease });
    });
  };

  const blink = (slow = false) => {
    scheduler.run("blink", (ctx) => {
      const closeDur = slow ? 0.3 : 0.07;
      const openDur = slow ? 0.38 : 0.14;
      const holdMs = slow ? 180 : 40;
      const closeEase: [number, number, number, number] = [0.4, 0, 1, 1];
      const openEase: [number, number, number, number] = [0.2, 1.15, 0.45, 1];
      ctx.busyFor((closeDur + openDur) * 1000 + holdMs + LID_STAGGER_MS);
      ctx.anim(rig.lidOpenL, slow ? 0.15 : 0, { duration: closeDur, ease: closeEase });
      ctx.after(LID_STAGGER_MS, () => {
        ctx.anim(rig.lidOpenR, slow ? 0.15 : 0, { duration: closeDur, ease: closeEase });
      });
      ctx.after(closeDur * 1000 + holdMs, () => {
        ctx.anim(rig.lidOpenL, 1, { duration: openDur, ease: openEase });
        ctx.after(LID_STAGGER_MS, () => {
          ctx.anim(rig.lidOpenR, 1, { duration: openDur, ease: openEase });
        });
      });
    });
  };

  const earFlick = (preferred?: Side) => {
    const side: Side = preferred ?? (Math.random() < 0.5 ? "left" : "right");
    const mv = side === "left" ? rig.earFlickOffsetL : rig.earFlickOffsetR;
    scheduler.run("ear", (ctx) => {
      ctx.busyFor(260);
      ctx.anim(mv, -8.5, { duration: 0.06, ease: [0, 0, 0.2, 1] });
      ctx.after(70, () => {
        ctx.anim(mv, 0, { duration: 0.17, ease: [0.34, 1.25, 0.64, 1] });
      });
    });
  };

  const measure = () => {
    rect = el.getBoundingClientRect();
  };

  // Throttled mouse tracking on fine pointers
  let moveScheduled = false;
  let queuedX = 0;
  let queuedY = 0;

  let delightUntil = 0;
  const voice = () => el.closest(".mew-capture")?.getAttribute("data-mode");
  const animating = () => voice() === "listening" || voice() === "thinking" || Date.now() < delightUntil;
  const onPointerMove = (e: PointerEvent) => {
    if (isCoarsePointer || e.pointerType !== "mouse") return;
    queuedX = e.clientX;
    queuedY = e.clientY;
    if (moveScheduled) return;
    moveScheduled = true;
    requestAnimationFrame(() => {
      moveScheduled = false;
      if (!tabVisible || !onScreen || !rect) return;
      const now = Date.now();
      lastPointerX = queuedX;
      lastPointerY = queuedY;
      pointerPresent = true;

      if (animating() || focusRunning || now - lastTypedAt < TYPING_CALM_MS) return;

      const { gx, gy, dist } = gazeFromClientPoint(lastPointerX, lastPointerY, rect, POLICY[mode].gain);
      if (dist <= R_FAR) {
        lastActiveAt = now;
        if (dist <= R_NEAR) setMode("curious");
        else setMode("tracking");
        if (!scheduler.isBusy("gaze")) {
          rig.gazeX.set(gx);
          rig.gazeY.set(gy);
        }
      } else if (mode === "tracking" || mode === "curious") {
        setMode("idle");
      }
    });
  };

  // Expressive touch/tap reaction on mobile (zero continuous touchmove loop, wakes cleanly on tap!)
  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType === "mouse") return;
    if (!tabVisible || !onScreen) return;
    measure();
    if (!rect) return;
    const now = Date.now();
    lastActiveAt = now;
    lastTouchAt = now;

    const { gx, gy, dist } = gazeFromClientPoint(e.clientX, e.clientY, rect, 0.9);
    const tappedCompanion = dist < 52 || Boolean((e.target as HTMLElement | null)?.closest?.(".sp-companion-btn"));
    setMode("curious");
    lookAt(gx, gy, 140);
    if (tappedCompanion) {
      earFlick();
      blink(false);
    } else if (!scheduler.isBusy("ear")) {
      earFlick(gx < 0 ? "left" : "right");
    }
  };

  const onPointerLeave = (e: PointerEvent) => {
    if (e.relatedTarget === null) {
      pointerPresent = false;
    }
  };

  // Zero-cost typing detection: holds a clear, calm attentive expression looking toward the paper
  const onEditorInput = (e: Event) => {
    const target = e.target as HTMLElement | null;
    if (!target?.closest?.(".cm-content")) return;
    const now = Date.now();
    lastTypedAt = now;
    lastActiveAt = now;
    if (focusRunning || animating()) return;
    if (mode !== "attentive") {
      setMode("attentive");
      lookAt(-0.42, -0.42, 180);
    }
    if (!moveScheduled && !isCoarsePointer) {
      moveScheduled = true;
      requestAnimationFrame(() => {
        moveScheduled = false;
        if (!onScreen || !tabVisible || mode !== "attentive") return;
        const caret = document.querySelector(".cm-focused .cm-cursor")?.getBoundingClientRect();
        if (caret && rect)
          lookAt(
            clamp((caret.left - rect.left) / innerWidth, -0.78, 0.78),
            clamp((caret.top - rect.top) / innerHeight, -0.78, 0.3),
            150,
          );
      });
    }
  };

  const onFocusState = (event: Event) => {
    const status = (event as CustomEvent<{ status?: string }>).detail?.status;
    focusRunning = status === "running";
    if (!tabVisible || !onScreen) return;
    if (focusRunning) {
      setMode("focused");
      lookAt(0, 0.14, 240);
    } else if (mode === "focused") {
      setMode("idle");
      lookAt(0, 0, 180);
    }
  };

  const onFocusCompleted = () => {
    focusRunning = false;
    if (!tabVisible || !onScreen) return;
    const now = Date.now();
    if (now - lastTaskReactionAt < TASK_REACTION_COOLDOWN_MS) return;
    lastTaskReactionAt = now;
    lastActiveAt = now;
    focusCompleteUntil = now + TOUCH_GLANCE_MS;
    setMode("curious");
    lookAt(0, -0.25, 160);
    earFlick();
    blink(false);
  };

  // Expressive subtle acknowledgment when completing a task on both desktop & mobile
  const onTaskCompleted = () => {
    if (!tabVisible || !onScreen) return;
    const now = Date.now();
    if (now - lastTaskReactionAt < TASK_REACTION_COOLDOWN_MS) return;
    lastTaskReactionAt = now;
    lastActiveAt = now;
    setMode("curious");
    earFlick();
    blink(false);
  };

  const tick = () => {
    if (!tabVisible || !onScreen) return;
    const now = Date.now();
    const state = voice();
    if (state === "thinking" || state === "listening") {
      if (mode !== state) {
        setMode(state);
        lookAt(state === "thinking" ? 0.38 : 0, state === "thinking" ? -0.8 : -0.18, 200);
      }
      if (now > nextBlinkAt) {
        blink();
        nextBlinkAt = now + 3900;
      }
      return;
    }
    if (now < delightUntil) return;
    if (mode === "thinking" || mode === "listening" || mode === "delighted") {
      setMode("idle");
      lookAt(0, 0);
    }
    const isTyping = now - lastTypedAt < TYPING_CALM_MS;
    const inTouchGlance = now - lastTouchAt < TOUCH_GLANCE_MS;
    const inFocusComplete = now < focusCompleteUntil;

    // Quiet resting pose during an active focus timer — no distracting glances or tracking
    if (focusRunning) {
      if (mode !== "focused") {
        setMode("focused");
        lookAt(0, 0.14, 240);
      }
      if (now > nextBlinkAt && !scheduler.isBusy("blink")) {
        blink(true);
        nextBlinkAt = now + rand(8000, 13000);
      }
      return;
    }

    // Let a completion reaction finish before the next typing tick restores the writing pose.
    if (inFocusComplete || (mode === "curious" && now - lastTaskReactionAt < 650)) {
      return;
    }

    if (isTyping) {
      if (mode !== "attentive") {
        setMode("attentive");
        lookAt(-0.42, -0.42, 180);
      }
      if (now > nextBlinkAt) {
        blink(false);
        nextBlinkAt = now + rand(4400, 7600);
      }
      return;
    }

    if (inTouchGlance) {
      if (now > nextBlinkAt && !scheduler.isBusy("blink")) {
        blink(false);
        nextBlinkAt = now + rand(3000, 5600);
      }
      return;
    }

    if (mode === "attentive" || mode === "focused" || (isCoarsePointer && mode === "curious")) {
      setMode("idle");
    }

    const idleMs = now - lastActiveAt;
    if (!pointerPresent || isCoarsePointer) {
      if (idleMs > DROWSY_AFTER_MS || (idleMs > 8000 && (new Date().getHours() >= 22 || new Date().getHours() < 5)))
        setMode("drowsy");
      else if (idleMs > BORED_AFTER_MS) setMode("bored");
      else if (mode === "bored" || mode === "drowsy") setMode("idle");
    }

    if (now > nextBlinkAt && !scheduler.isBusy("blink")) {
      blink(mode === "drowsy");
      const interval = mode === "drowsy" || mode === "bored" ? rand(5600, 9400) : rand(2600, 5800);
      nextBlinkAt = now + interval;
    }

    // Subtle idle eye glances (and occasional ear flick on mobile so Batcat clearly feels alive)
    if (now > nextLookAt && (mode === "idle" || mode === "bored") && !scheduler.isBusy("gaze")) {
      let nextIdx = Math.floor(Math.random() * IDLE_LOOK_TARGETS.length);
      if (nextIdx === lookIndex) nextIdx = (nextIdx + 1) % IDLE_LOOK_TARGETS.length;
      lookIndex = nextIdx;
      const [tx, ty] = IDLE_LOOK_TARGETS[nextIdx];
      lookAt(tx, ty, SACCADE_MS);
      if (isCoarsePointer && mode === "idle" && Math.random() < 0.35) {
        earFlick(tx < 0 ? "left" : "right");
      }
      nextLookAt = now + (isCoarsePointer ? rand(3800, 7200) : rand(6800, 13000));
    }
  };

  const suspend = () => {
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
    scheduler.cancelAll();
    pointerPresent = false;
    if (!isCoarsePointer) {
      window.removeEventListener("pointermove", onPointerMove);
    }
  };

  const resume = () => {
    if (timer !== null) return;
    measure();
    if (focusRunning && mode !== "focused") {
      setMode("focused");
      lookAt(0, 0.14, 240);
    }
    if (!isCoarsePointer) {
      window.addEventListener("pointermove", onPointerMove, { passive: true });
    }
    timer = window.setInterval(tick, TICK_MS);
  };

  const sync = () => {
    if (tabVisible && onScreen) resume();
    else suspend();
  };

  const onVisibility = () => {
    tabVisible = document.visibilityState === "visible";
    sync();
  };

  const io = new IntersectionObserver(
    ([entry]) => {
      onScreen = entry.isIntersecting;
      sync();
    },
    { rootMargin: "40px" },
  );
  io.observe(el);

  const celebrate = () => {
    if (focusRunning || !tabVisible || !onScreen || animating()) return;
    delightUntil = Date.now() + 1100;
    setMode("delighted");
    lookAt(0, -0.32, 180);
    earFlick();
    blink();
  };
  window.addEventListener("sp-weekly-win", celebrate);
  window.addEventListener("resize", measure, { passive: true });
  window.addEventListener("pointerdown", onPointerDown, { passive: true });
  window.addEventListener("pointerout", onPointerLeave, { passive: true });
  document.addEventListener("visibilitychange", onVisibility);
  document.addEventListener("input", onEditorInput, { passive: true });
  window.addEventListener("sp-task-completed", onTaskCompleted);
  window.addEventListener("sp-focus-state", onFocusState);
  window.addEventListener("sp-focus-completed", onFocusCompleted);

  if (focusRunning && tabVisible && onScreen) {
    setMode("focused");
    lookAt(0, 0.14, 240);
  }
  sync();
  if (!focusRunning && el.closest("footer")) {
    lookAt(-0.34, -0.26, 240);
    earFlick("left");
  }

  return () => {
    suspend();
    io.disconnect();
    window.removeEventListener("sp-weekly-win", celebrate);
    window.removeEventListener("resize", measure);
    window.removeEventListener("pointerdown", onPointerDown);
    window.removeEventListener("pointerout", onPointerLeave);
    document.removeEventListener("visibilitychange", onVisibility);
    document.removeEventListener("input", onEditorInput);
    window.removeEventListener("sp-task-completed", onTaskCompleted);
    window.removeEventListener("sp-focus-state", onFocusState);
    window.removeEventListener("sp-focus-completed", onFocusCompleted);
  };
}
